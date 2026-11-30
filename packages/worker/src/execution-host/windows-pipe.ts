import { spawn } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type Socket } from "node:net";
import { createInterface } from "node:readline";
import { windowsPowerShell } from "../platform/process/windows-job.js";

// Node's Windows pipe listener uses the default DACL. Set the DACL at pipe
// creation using .NET and pass the byte stream to Node over an authenticated
// loopback link. The broker dies when its parent's stdin closes.
const brokerScript = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.IO;
using System.IO.Pipes;
using System.Net;
using System.Net.Sockets;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Threading.Tasks;

public static class FoundryPipe {
    public static void Run(string name, int port, byte[] key) {
        var user = WindowsIdentity.GetCurrent().User;
        var network = new SecurityIdentifier(WellKnownSidType.NetworkSid, null);
        var acl = new PipeSecurity();
        acl.SetAccessRuleProtection(true, false);
        acl.AddAccessRule(new PipeAccessRule(network, PipeAccessRights.FullControl, AccessControlType.Deny));
        acl.AddAccessRule(new PipeAccessRule(user, PipeAccessRights.FullControl, AccessControlType.Allow));
        Task.Run(() => { Console.ReadLine(); Environment.Exit(0); });

        bool first = true;
        while (true) {
            var pipe = new NamedPipeServerStream(name, PipeDirection.InOut,
                NamedPipeServerStream.MaxAllowedServerInstances, PipeTransmissionMode.Byte,
                PipeOptions.Asynchronous, 0, 0, acl);
            bool owned = false;
            try {
                if (first) {
                    var applied = pipe.GetAccessControl();
                    var rules = applied.GetAccessRules(true, true, typeof(SecurityIdentifier));
                    if (!applied.AreAccessRulesProtected || rules.Count != 2 ||
                        !ExpectedRule((PipeAccessRule)rules[0], network, AccessControlType.Deny) ||
                        !ExpectedRule((PipeAccessRule)rules[1], user, AccessControlType.Allow))
                        throw new InvalidOperationException("Execution pipe does not have a private DACL");
                    Console.WriteLine("ready");
                    first = false;
                }
                pipe.WaitForConnection();
                Relay(pipe, port, key);
                owned = true;
            } finally {
                if (!owned) pipe.Dispose();
            }
        }
    }

    private static bool ExpectedRule(PipeAccessRule rule, SecurityIdentifier sid, AccessControlType type) {
        return rule.IdentityReference.Equals(sid) && rule.AccessControlType == type &&
            rule.PipeAccessRights == PipeAccessRights.FullControl;
    }

    private static async void Relay(NamedPipeServerStream pipe, int port, byte[] key) {
        using (pipe)
        using (var client = new TcpClient()) {
            try {
                await client.ConnectAsync(IPAddress.Loopback, port);
                using (var stream = client.GetStream()) {
                    await stream.WriteAsync(key, 0, key.Length);
                    await Task.WhenAny(pipe.CopyToAsync(stream), stream.CopyToAsync(pipe));
                }
            } catch (IOException) { }
              catch (SocketException) { }
        }
    }
}
'@
[FoundryPipe]::Run($env:FOUNDRY_PIPE_NAME, [int]$env:FOUNDRY_PIPE_PORT,
    [Convert]::FromBase64String($env:FOUNDRY_PIPE_RELAY_KEY))
`;

const pipePrefix = "\\\\.\\pipe\\foundry-execution-";
const proofTimeoutMs = 5_000;

function pipeProof(path: string, token: string): Buffer {
  return createHmac("sha256", token).update(path).digest();
}

/** Check the broker/host before sending the worker's control token. */
export async function verifyExecutionPipe(
  socket: Socket,
  path: string,
  token: string,
): Promise<void> {
  if (path.startsWith(pipePrefix)) {
    try {
      await expectPrefix(socket, pipeProof(path, token));
    } catch {
      throw new Error("Execution host authentication failed (pipe identity)");
    }
  }
}

function expectPrefix(socket: Socket, expected: Buffer): Promise<void> {
  return new Promise((done, reject) => {
    const timer = setTimeout(failed, proofTimeoutMs);
    function cleanup() {
      clearTimeout(timer);
      socket.off("readable", read);
      socket.off("close", failed);
      socket.off("error", failed);
    }
    function failed() {
      cleanup();
      reject(new Error("Execution pipe authentication failed"));
    }
    function read() {
      const value = socket.read(expected.length) as Buffer | null;
      if (!value) return;
      if (value.length !== expected.length || !timingSafeEqual(value, expected))
        return failed();
      cleanup();
      done();
    }
    socket.on("readable", read);
    socket.once("close", failed);
    socket.once("error", failed);
    read();
  });
}

export async function listenWindowsExecutionPipe(
  path: string,
  token: string,
  accept: (socket: Socket) => void,
): Promise<() => void> {
  const relayKey = randomBytes(32);
  const listener = createServer((socket) => {
    socket.on("error", () => socket.destroy());
    void expectPrefix(socket, relayKey).then(
      () => {
        socket.write(pipeProof(path, token));
        accept(socket);
      },
      () => socket.destroy(),
    );
  });
  await new Promise<void>((done, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", () => done());
  });
  const address = listener.address();
  if (!address || typeof address === "string")
    throw new Error("Missing execution pipe relay address");
  const [command, args] = windowsPowerShell(brokerScript);
  const broker = spawn(command, args, {
    env: {
      ...process.env,
      FOUNDRY_PIPE_NAME: path.slice("\\\\.\\pipe\\".length),
      FOUNDRY_PIPE_PORT: String(address.port),
      FOUNDRY_PIPE_RELAY_KEY: relayKey.toString("base64"),
    },
    windowsHide: true,
    stdio: ["pipe", "pipe", "inherit"],
  });
  let closing = false;
  const close = () => {
    closing = true;
    listener.close();
    broker.stdin.destroy();
  };
  broker.stdin.on("error", () => broker.stdin.destroy());
  const lines = createInterface({ input: broker.stdout });
  try {
    await new Promise<void>((done, reject) => {
      const timeout = setTimeout(
        () => reject(new Error("Execution pipe broker startup timed out")),
        20_000,
      );
      broker.once("error", reject);
      broker.once("exit", (code) =>
        reject(new Error(`Execution pipe broker exited (${code})`)),
      );
      lines.once("line", (line) => {
        clearTimeout(timeout);
        if (line === "ready") done();
        else reject(new Error("Execution pipe broker did not report ready"));
      });
      broker.once("close", () => clearTimeout(timeout));
    });
  } catch (error) {
    close();
    throw error;
  } finally {
    lines.close();
  }
  broker.once("exit", (code) => {
    if (!closing)
      throw new Error(`Windows execution pipe broker stopped (${code})`);
  });
  return close;
}

import type { DaemonConfig } from "../../platform/config.js";

export interface ServiceHost {
  cliPath?: string;
  macApp?: boolean;
  /** Launch the active runtime through the stable Windows launcher. */
  windowsRuntime?: boolean;
  /**
   * An update rewrites the service with the settings it already has and
   * never reads them from the invoking shell, which may be a session's
   * (its proxy, its native homes); only `install` takes them from a shell.
   */
  keepSettings?: boolean;
}

export interface ServiceInstallRequest {
  config: DaemonConfig;
  host: ServiceHost;
  env: Record<string, string>;
  logs: { err: string; out: string };
  noStart: boolean;
  serviceArgs: string[];
}

export interface PlatformServiceManager {
  readonly platform: NodeJS.Platform;
  readEnvironment(): Record<string, string>;
  isInstalled(): boolean;
  installedVersionLabel(): string | undefined;
  install(request: ServiceInstallRequest): boolean;
  reinstall(
    host: ServiceHost,
    helpers: {
      stopDaemonProcess: () => Promise<void>;
      installService: (args: string[], host?: ServiceHost) => boolean;
    },
  ): Promise<boolean>;
  uninstall(): void;
  printStatus(): void;
}

import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

function reply(response, status, data) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(JSON.stringify(data));
}

const server = createServer(async (request, response) => {
  if (request.method === "GET" && request.url === "/fixture/capabilities") {
    reply(response, 200, { scope: "full" });
    return;
  }
  if (request.method === "GET" && request.url === "/fixture/routes") {
    reply(response, 200, {
      routes: [{ method: "POST", path: "/fixture/write", access: "write" }],
    });
    return;
  }
  if (request.method !== "POST" || request.url !== "/fixture/write") {
    reply(response, 404, { error: "Unknown fixture route" });
    return;
  }

  const type = request.headers["content-type"] ?? "";
  const isJSON = type.split(";")[0].trim().toLowerCase() === "application/json";
  let body = "";
  for await (const chunk of request) {
    body += chunk;
    if (body.length > 4096) {
      reply(response, 413, { error: "Fixture payload too large" });
      return;
    }
  }
  let marker;
  let status = 415;
  if (isJSON) {
    status = 400;
    try {
      marker = JSON.parse(body)?.marker;
      if (typeof marker === "string" && /^DEV381-[a-z0-9-]+$/.test(marker))
        status = 201;
    } catch {
      // Malformed JSON is a bad fixture request.
    }
  }
  const id = status === 201 ? randomUUID() : undefined;
  console.log(
    JSON.stringify({
      method: request.method,
      isJSON,
      status,
      marker: id ? marker : undefined,
      id,
    }),
  );
  reply(
    response,
    status,
    id ? { id } : { error: "Expected a JSON fixture marker" },
  );
});

server.listen(Number(process.argv[2] ?? 31987), "127.0.0.1", () => {
  console.log(JSON.stringify({ listening: server.address().port }));
});

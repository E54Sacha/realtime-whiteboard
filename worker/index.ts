import { ROOM_ID } from "../shared/protocol";

export { Room } from "./room";

/** 128 random bits: a room's address can't be guessed, and that's its only protection. */
function newRoomId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return btoa(String.fromCharCode(...bytes))
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replaceAll("=", "");
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);

    // Other websites must not use this API from their visitors' browsers.
    const origin = request.headers.get("Origin");
    if (origin && origin !== url.origin) return new Response("Forbidden", { status: 403 });

    if (url.pathname === "/api/rooms" && request.method === "POST") {
      const id = newRoomId();
      await env.ROOMS.getByName(id).create();
      return Response.json({ id }, { status: 201 });
    }

    const id = url.pathname.match(/^\/api\/rooms\/([^/]+)$/)?.[1];
    if (id && ROOM_ID.test(id)) return env.ROOMS.getByName(id).fetch(request);

    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;

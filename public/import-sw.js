// Receives files from Android's share menu. They wait in this browser's cache until the import
// page, which may have to sign in with Google first, picks them up.

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "POST" || new URL(event.request.url).pathname !== "/import/share") return;
  event.respondWith(
    (async () => {
      const files = (await event.request.formData()).getAll("files").filter((f) => f instanceof File);
      await caches.delete("shared-files");
      const cache = await caches.open("shared-files");
      await Promise.all(files.map((file, i) => cache.put(`/import/shared/${i}?name=${encodeURIComponent(file.name)}`, new Response(file))));
      return Response.redirect("/import", 303);
    })(),
  );
});

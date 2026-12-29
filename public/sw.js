// BillDesk notifications only. It stores nothing and never touches page loading, so BillDesk always
// comes fresh from the server.
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("push", event => {
  let m = {};
  try { m = event.data.json(); } catch { /* Phones require something to be shown for every message. */ }
  event.waitUntil(self.registration.showNotification(m.title || "BillDesk", {
    body: m.body || "Open BillDesk to see what is waiting.", tag: m.tag || "billdesk", renotify: true,
    icon: "/images/billdesk-192.png", badge: "/images/billdesk-badge.png", data: { bill: m.bill || null },
  }));
});
self.addEventListener("notificationclick", event => {
  event.notification.close();
  const bill = event.notification.data?.bill;
  event.waitUntil((async () => {
    const pages = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    const open = pages.find(p => new URL(p.url).pathname === "/");
    // An open BillDesk is told what to show rather than reloaded, so nothing half-typed is lost to a reload.
    if (open) { open.postMessage({ type: "billdesk-open", bill }); return open.focus(); }
    return self.clients.openWindow(bill ? "/?open=" + encodeURIComponent(bill) : "/");
  })());
});

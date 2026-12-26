/** Permission prompts need a user gesture. Never await a prompt on the Send path. */
let requested = false;
export function requestNotificationPermission() {
  if (
    requested ||
    typeof Notification === "undefined" ||
    Notification.permission !== "default"
  )
    return;
  requested = true;
  try {
    void Notification.requestPermission()?.catch(() => {});
  } catch {
    // Some embedded browsers expose Notifications but prohibit permission requests.
  }
}

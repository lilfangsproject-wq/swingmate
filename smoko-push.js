/* Per-device, one-shot reminders. Only schedule from an explicit user gesture. */
window.SwingMateSmoko = (() => {
  const tokenKey = "swingmate_smoko_token";
  const scheduleKey = "swingmate_smoko_schedule";
  const fallback = "Set a phone alarm instead.";

  function guidance() {
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) ||
      (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
    if (ios && !navigator.standalone && !window.matchMedia("(display-mode: standalone)").matches) {
      return `On iOS 16.4 or later, use Share → Add to Home Screen, then open SwingMate from its icon. ${fallback}`;
    }
    if (!window.isSecureContext || !navigator.serviceWorker || !window.PushManager || !window.Notification) {
      return `Web Push isn’t supported here. ${fallback}`;
    }
    if (Notification.permission === "denied") return `Allow notifications in device or site settings. ${fallback}`;
    return "";
  }

  function current() {
    try {
      const record = JSON.parse(localStorage.getItem(scheduleKey));
      const next = (record?.times || [record?.at]).find(at => at > Date.now());
      return next ? {...record, at: next} : null;
    } catch { return null; }
  }

  async function change(method, token, body) {
    const res = await fetch("/api/smoko", {
      method, headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
      body: JSON.stringify(body)
    });
    const data = await res.json();
    if (!res.ok || !data.ok) throw new Error(data.error || "Could not confirm the reminder change.");
    return data;
  }

  async function schedule({ at, times = [at], shiftDate }) {
    const hint = guidance();
    if (hint) throw new Error(hint);
    if (!Number.isSafeInteger(at) || at <= Date.now()) throw new Error("Choose a shift with an upcoming break.");
    // Keep the prompt on the original click stack, especially on iOS.
    const permission = Notification.permission === "granted" ? "granted" : await Notification.requestPermission();
    if (permission !== "granted") throw new Error(guidance() || `Notifications weren’t enabled. ${fallback}`);
    const reg = await navigator.serviceWorker.getRegistration();
    if (!reg?.active || !reg.pushManager) throw new Error(`SwingMate isn’t ready for push. Reopen it online and try again. ${fallback}`);
    let subscription = await reg.pushManager.getSubscription();
    if (!subscription) {
      const res = await fetch("/api/push/key", { cache: "no-store" });
      const { publicKey } = await res.json();
      if (!res.ok || !publicKey) throw new Error(`Push isn’t configured. ${fallback}`);
      const key = Uint8Array.from(atob(publicKey.replace(/-/g, "+").replace(/_/g, "/")), c => c.charCodeAt(0));
      subscription = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key });
    }
    let token = localStorage.getItem(tokenKey);
    if (!token) { token = crypto.randomUUID(); localStorage.setItem(tokenKey, token); }
    await change("PUT", token, { at, times, shiftDate, subscription });
    const record = { at, times, shiftDate };
    localStorage.setItem(scheduleKey, JSON.stringify(record));
    return record;
  }

  async function cancel() {
    const token = localStorage.getItem(tokenKey);
    if (token) await change("DELETE", token);
    localStorage.removeItem(scheduleKey);
    // Flight alerts can use the same browser subscription; never unsubscribe here.
  }

  return { schedule, cancel, current, guidance };
})();

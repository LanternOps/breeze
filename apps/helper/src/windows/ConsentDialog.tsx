// apps/helper/src/windows/ConsentDialog.tsx
import { useEffect, useRef, useState, type CSSProperties } from "react";
import { useT } from "../i18n/uiContext";

export interface ConsentRequest {
  sessionId: string;
  technicianName: string | null;   // null => "A technician"
  technicianEmail: string | null;  // null => omit line
  orgName: string | null;
  timeoutMs: number;
  onTimeout: "proceed" | "block";
  /** Present for a v2 prompt (see ConsentWindow.tsx); null/absent for v1. */
  nonce?: string | null;
}

// The window is 380 by 300. With large text or a long name the whole card
// scrolls. The body never shrinks or scrolls by itself: it could shrink to
// nothing and leave Allow on screen without what it allows.
const SCROLL_CARD: CSSProperties = { maxHeight: "100%", overflowY: "auto" };
const BODY: CSSProperties = { flex: "0 0 auto", overflowWrap: "anywhere" };
const KEEP: CSSProperties = { flexShrink: 0 };

export function ConsentDialog({
  req, onDecision, countdownRunning = true,
}: {
  req: ConsentRequest;
  onDecision: (allow: boolean, reason: "user" | "timeout") => void;
  /** False until the prompt is confirmed on screen (v2); the countdown starts then. */
  countdownRunning?: boolean;
}) {
  const t = useT();
  const [remainingMs, setRemainingMs] = useState(req.timeoutMs);
  const denyRef = useRef<HTMLButtonElement>(null);

  useEffect(() => denyRef.current?.focus({ preventScroll: true }), []);

  useEffect(() => {
    if (!countdownRunning) return;
    const started = performance.now();
    const id = window.setInterval(() => {
      const left = req.timeoutMs - (performance.now() - started);
      if (left <= 0) { window.clearInterval(id); setRemainingMs(0); onDecision(req.onTimeout === "proceed", "timeout"); }
      else setRemainingMs(left);
    }, 200);
    return () => window.clearInterval(id);
  }, [req, onDecision, countdownRunning]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") onDecision(false, "user"); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onDecision]);

  const secs = Math.ceil(remainingMs / 1000);
  const countdown = `${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`;
  const urgent = secs <= 5;
  const label = req.onTimeout === "proceed"
    ? t("consent.autoProceed", { countdown })
    : t("consent.autoBlock", { countdown });
  const name = req.technicianName ?? t("consent.fallbackName");
  const initials = req.technicianName
    ? req.technicianName.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase()
    : "◐";

  return (
    <div className="helper-consent-overlay" role="alertdialog"
         aria-labelledby="consent-title" aria-describedby={`consent-name consent-body${req.orgName ? " consent-org" : ""}`}>
      <div className="helper-consent-card" style={SCROLL_CARD}>
        <div className="helper-consent-header" style={KEEP}>
          <span className="helper-consent-icon" aria-hidden>▣</span>
          <span id="consent-title" className="helper-consent-title">{t("consent.title")}</span>
        </div>
        <div className="helper-consent-body" style={BODY}>
          <div className="helper-consent-identity">
            <span className="helper-consent-avatar" aria-hidden>{initials}</span>
            <div className="helper-consent-who">
              <span id="consent-name" className="helper-consent-name">{name}</span>
              {req.technicianEmail && <span className="helper-consent-email">{req.technicianEmail}</span>}
            </div>
          </div>
          <p id="consent-body" className="helper-consent-desc">
            {t("consent.body")}
          </p>
          {req.orgName && <div id="consent-org" className="helper-consent-meta">{t("consent.requestedJustNow", { org: req.orgName })}</div>}
        </div>
        <div className="helper-consent-footer" style={{ ...KEEP, flexWrap: "wrap" }}>
          <span className={`helper-consent-countdown${urgent ? " is-urgent" : ""}`}>{label}</span>
          <div className="helper-consent-actions" style={{ flexWrap: "wrap" }}>
            <button ref={denyRef} className="helper-btn helper-btn-deny"
                    onClick={() => onDecision(false, "user")}>{t("consent.deny")}</button>
            <button className="helper-btn helper-btn-accept"
                    onClick={() => onDecision(true, "user")}>{t("consent.allow")}</button>
          </div>
        </div>
      </div>
    </div>
  );
}

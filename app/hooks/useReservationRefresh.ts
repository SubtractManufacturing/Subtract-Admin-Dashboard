import { useRevalidator } from "@remix-run/react";
import { useEffect } from "react";

// Another shop or staff member can change a reservation in a different session.
export function useReservationRefresh(enabled: boolean) {
  const { state, revalidate } = useRevalidator();
  useEffect(() => {
    if (!enabled || state !== "idle") return;
    const refresh = () => {
      if (document.visibilityState === "visible") revalidate();
    };
    const timer = window.setInterval(refresh, 30_000);
    window.addEventListener("focus", refresh);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener("focus", refresh);
    };
  }, [enabled, state, revalidate]);
}

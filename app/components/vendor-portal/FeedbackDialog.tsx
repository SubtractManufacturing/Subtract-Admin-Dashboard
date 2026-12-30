import { useId, useRef, useState } from "react";
import { useRevalidator } from "@remix-run/react";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "~/components/ui/dialog";
import { Input } from "~/components/ui/input";
import {
  reasonLabels,
  type FeedbackResult,
  type FieldErrors,
} from "~/lib/vendor-portal/feedback";
import type { VendorJob } from "~/lib/vendor-portal/types";

// Only reload after success. A stale job's detail loader would otherwise
// replace the form with a 404 on a conflict.
function useFeedback(url: string) {
  const { revalidate } = useRevalidator();
  const [pending, setPending] = useState(false);
  const [errors, setErrors] = useState<FieldErrors>({});
  async function send(body: FormData, saved: (hidden: boolean) => void) {
    setPending(true);
    setErrors({});
    try {
      const response = await fetch(url + "/feedback", { method: "POST", body });
      // Signed out or no longer a member. Reloading replaces the page.
      const json = response.headers.get("Content-Type")?.includes("json");
      if (response.redirected || (response.status === 403 && !json))
        return window.location.reload();
      const data: FeedbackResult = await response.json();
      if ("errors" in data) setErrors(data.errors);
      else if ("error" in data) setErrors({ form: data.error });
      else if (data.ok && response.ok) {
        saved(data.notInterested);
        revalidate();
      } else setErrors({ form: "Could not save feedback. Please try again." });
    } catch {
      setErrors({ form: "Could not save feedback. Please try again." });
    } finally {
      setPending(false);
    }
  }
  return { pending, errors, send };
}

export function PutBack({
  url,
  undo,
  onSaved,
}: {
  url: string;
  undo?: boolean;
  onSaved: () => void;
}) {
  const { pending, errors, send } = useFeedback(url);
  return (
    <>
      <Button
        size="sm"
        variant="link"
        disabled={pending}
        onClick={() => send(new FormData(), onSaved)}
      >
        {undo ? "Undo" : "Put back on my board"}
      </Button>
      {errors.form && <span role="alert">{errors.form}</span>}
    </>
  );
}

export function FeedbackDialog({
  job,
  url,
  onMove,
}: {
  job: VendorJob;
  url: string;
  onMove?: (hidden: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <>
      <Button
        variant="outline"
        size="sm"
        ref={trigger}
        onClick={() => setOpen(true)}
      >
        Give feedback
      </Button>
      {open && (
        <FeedbackForm
          job={job}
          url={url}
          onMove={onMove}
          close={() => setOpen(false)}
          restoreFocus={() => trigger.current?.focus({ preventScroll: true })}
        />
      )}
    </>
  );
}

function FeedbackForm({
  job,
  url,
  onMove,
  close,
  restoreFocus,
}: {
  job: VendorJob;
  url: string;
  onMove?: (hidden: boolean) => void;
  close: () => void;
  restoreFocus: () => void;
}) {
  const [pay, setPay] = useState(false);
  const [days, setDays] = useState(false);
  const { pending, errors, send } = useFeedback(url);
  const moved = useRef(false);
  const hidden = !!job.feedback?.notInterested;
  const id = useId();
  function field(key: keyof FieldErrors) {
    return errors[key]
      ? ({ "aria-invalid": true, "aria-describedby": id + key } as const)
      : {};
  }
  function error(key: keyof FieldErrors) {
    return (
      errors[key] && (
        <p id={id + key} role="alert">
          {errors[key]}
        </p>
      )
    );
  }
  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next && !pending) close();
      }}
    >
      <DialogContent
        className="vp feedback-dialog"
        closeLabel="Close feedback"
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (!moved.current) restoreFocus();
        }}
      >
        <DialogTitle>Feedback for {job.orderNumber}</DialogTitle>
        <DialogDescription>This is feedback, not a bid.</DialogDescription>
        <form
          {...field("form")}
          onSubmit={(event) => {
            event.preventDefault();
            if (pending) return;
            const data = new FormData(event.currentTarget);
            send(data, (next) => {
              if (next !== hidden && onMove) {
                moved.current = true;
                onMove(next);
              }
              close();
            });
          }}
        >
          <fieldset {...field("reasons")}>
            <legend>Reasons</legend>
            <div className="feedback-reasons">
              {Object.entries(reasonLabels).map(([key, label]) => (
                <label key={key}>
                  <input
                    type="checkbox"
                    name="reasons"
                    value={key}
                    onChange={(event) => {
                      if (key === "pay_too_low") setPay(event.target.checked);
                      if (key === "lead_time_too_short")
                        setDays(event.target.checked);
                    }}
                  />
                  <span>
                    {label}
                    {key === "cannot_make" && (
                      <small>Size, material, tolerance or finish</small>
                    )}
                  </span>
                </label>
              ))}
            </div>
            {error("reasons")}
          </fieldset>
          {(pay || days) && (
            <fieldset>
              <legend>
                What would work? <span>(optional)</span>
              </legend>
              <div className="feedback-targets">
                {pay && (
                  <div>
                    <label htmlFor={id + "pay"}>Whole job pay ($)</label>
                    <Input
                      name="targetPay"
                      id={id + "pay"}
                      inputMode="decimal"
                      {...field("targetPay")}
                    />
                    {error("targetPay")}
                  </div>
                )}
                {days && (
                  <div>
                    <label htmlFor={id + "days"}>Business days needed</label>
                    <Input
                      name="targetLeadTime"
                      id={id + "days"}
                      inputMode="numeric"
                      {...field("targetLeadTime")}
                    />
                    {error("targetLeadTime")}
                  </div>
                )}
              </div>
            </fieldset>
          )}
          <div>
            <label className="font-semibold" htmlFor={id + "comment"}>
              Comment
            </label>
            <textarea
              name="comment"
              id={id + "comment"}
              rows={2}
              maxLength={2000}
              {...field("comment")}
            />
            {error("comment")}
          </div>
          <label>
            <input
              name="notInterested"
              type="checkbox"
              defaultChecked={hidden}
            />
            Not interested, remove from my board
          </label>
          {error("form")}
          <Button type="submit" disabled={pending}>
            {pending ? "Sending…" : "Send"}
          </Button>
        </form>
      </DialogContent>
    </Dialog>
  );
}

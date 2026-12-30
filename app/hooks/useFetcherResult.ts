import { useEffect, useRef } from "react";

/**
 * Calls `onResult` once for every finished submission of a fetcher.
 *
 * A fetcher keeps its last answer. An effect that reacts to `fetcher.data` also
 * runs again when a callback or the revalidator changes identity, which reloads
 * the page for ever or closes a dialog that was just opened again.
 */
export function useFetcherResult<T>(
  fetcher: { state: "idle" | "loading" | "submitting"; data: T | undefined },
  onResult: (data: T) => void,
) {
  const { state, data } = fetcher;
  const onResultRef = useRef(onResult);
  const handled = useRef(data);
  const wasBusy = useRef(false);

  useEffect(() => {
    onResultRef.current = onResult;
  });

  useEffect(() => {
    if (state !== "idle") {
      wasBusy.current = true;
      return;
    }
    if (!wasBusy.current && data === handled.current) return;
    wasBusy.current = false;
    handled.current = data;
    if (data !== undefined && data !== null) onResultRef.current(data);
  }, [state, data]);
}

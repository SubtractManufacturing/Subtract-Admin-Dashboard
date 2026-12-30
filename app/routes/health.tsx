import type { LoaderFunction } from "@remix-run/node";
import { json } from "@remix-run/node";
import { getEnv } from "~/lib/env.server";
import { refusePortalHost } from "~/lib/portal/origin.server";

export const loader: LoaderFunction = async ({ request }) => {
  refusePortalHost(request);
  return json(
    {
      status: "healthy",
      timestamp: new Date().toISOString(),
      service: "subtract-frontend",
      version: getEnv("RELEASE_VERSION") || "Unable to load version",
    },
    {
      status: 200,
      headers: {
        "Cache-Control": "no-cache, no-store, must-revalidate",
      },
    }
  );
};

import {
  isRouteErrorResponse,
  Outlet,
  useRouteError,
} from "@remix-run/react";
import { PortalPage, TextLink } from "~/components/portal/PortalPage";
import styles from "~/components/vendor-portal/portal.css?url";

export const links = () => [{ rel: "stylesheet", href: styles }];
export const meta = () => [{ title: "Subtract portal" }];

export default function Portal() {
  return <Outlet />;
}

export function ErrorBoundary() {
  const error = useRouteError();
  const status = isRouteErrorResponse(error) ? error.status : 500;
  return (
    <PortalPage title={status < 500 ? "Page unavailable" : "Something went wrong"}>
      <p>
        {status < 500
          ? "This page does not exist or your sign-in does not have access to it."
          : "The portal is temporarily unavailable. Try again in a few minutes."}
      </p>
      <TextLink to="/portal">Go to the portal home</TextLink>
    </PortalPage>
  );
}

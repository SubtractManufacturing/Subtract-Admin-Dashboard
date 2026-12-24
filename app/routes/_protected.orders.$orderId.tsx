import { loadTransactionAddresses } from "~/lib/transaction-addresses.server";
import { orderReservation } from "~/lib/job-board/reservations.server";
import { json, type ActionFunctionArgs, type LoaderFunctionArgs } from "@remix-run/node";
import OrderDetailPage from "~/components/orders/OrderDetailPage";
import { requireAuth, withAuthHeaders } from "~/lib/auth.server";
import { handleOrderAction } from "~/lib/order-detail/action.server";
import { loadOrderDetail } from "~/lib/order-detail/loader";
import { createOrderLoaderDeps } from "~/lib/order-detail/loader.server";

// Thin by design: what loads, what each action does and what renders all live
// behind seams. See docs/architecture-map.md ("Detail routes").

export async function loader({ request, params }: LoaderFunctionArgs) {
  const { user, userDetails, headers } = await requireAuth(request);
  const data = await loadOrderDetail(
    { orderNumber: params.orderId, user, userDetails },
    createOrderLoaderDeps(),
  );
  const transactionAddresses = data.order.customerAccountId
    ? await loadTransactionAddresses("order", data.order.id)
    : null;
  const reservation = data.order.status === "Waiting_For_Shop_Selection"
    ? await orderReservation(data.order.id) : null;
  return withAuthHeaders(json({ ...data, transactionAddresses, reservation }), headers);
}

export async function action(args: ActionFunctionArgs) {
  return handleOrderAction(args);
}

export default function OrderDetailRoute() {
  return <OrderDetailPage />;
}

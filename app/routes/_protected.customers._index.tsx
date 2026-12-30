import { isUnlocked } from "~/lib/organizations/gate.server";
import { authorize } from "~/lib/authorization/authorize";
import { json, redirect } from "@remix-run/node"
import { useLoaderData, useFetcher, Link, useNavigate, useSearchParams } from "@remix-run/react"
import { useState } from "react"
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node"
import { Archive, ArrowUpDown } from "lucide-react"

import { getCustomers, createCustomer, updateCustomer, archiveCustomer } from "~/lib/customers"
import type { Customer, CustomerInput, CustomerEventContext } from "~/lib/customers"
import { requireAuth, withAuthHeaders } from "~/lib/auth.server"
import { parseCustomerSortBy } from "~/lib/customer-sort"

import { APP_TIMEZONE } from "~/lib/business-days"
import ListPage from "~/components/shared/ListPage"
import Button from "~/components/shared/Button"
import Modal from "~/components/shared/Modal"
import { useViewToggle } from "~/components/shared/ViewToggle"
import { DataTable } from "~/components/shared/DataTable"
import { InputField, PhoneInputField } from "~/components/shared/FormField"
import { listCardStyles } from "~/utils/tw-styles"

export async function loader({ request }: LoaderFunctionArgs) {
  const { user, userDetails, headers, actor } = await requireAuth(request)
  const canViewCutover = authorize(actor, "cutover.view").allowed
  const canMerge = await isUnlocked() && authorize(actor, "organization.merge").allowed
  const url = new URL(request.url)
  const sortBy = parseCustomerSortBy(url.searchParams.get("sort"))
  
  try {
    const customers = await getCustomers({ sortBy })
    return withAuthHeaders(
      json({ customers, sortBy, user, userDetails, canViewCutover, canMerge }),
      headers
    )
  } catch (error) {
    console.error("Customers loader error:", error)
    return withAuthHeaders(
      json({ customers: [], sortBy, user, userDetails, canViewCutover, canMerge }),
      headers
    )
  }
}

export async function action({ request }: ActionFunctionArgs) {
  const { user, userDetails, headers } = await requireAuth(request)
  const formData = await request.formData()
  const intent = formData.get("intent")

  const eventContext: CustomerEventContext = {
    userId: user?.id,
    userEmail: user?.email || userDetails?.name || undefined,
  }

  try {
    switch (intent) {
      case "create": {
        const companyName = formData.get("companyName") as string || null
        const contactName = formData.get("contactName") as string || null

        // Auto-generate displayName: prefer companyName, fallback to contactName
        const displayName = companyName || contactName || "Unnamed Customer"

        const customerData: CustomerInput = {
          displayName,
          companyName,
          contactName,
          email: formData.get("email") as string || null,
          phone: formData.get("phone") as string || null,
        }
        const newCustomer = await createCustomer(customerData, eventContext)
        return withAuthHeaders(redirect(`/customers/${newCustomer.id}`), headers)
      }
      case "update": {
        const id = String(formData.get("id") ?? "")
        const customerData: Partial<CustomerInput> = {
          displayName: formData.get("displayName") as string,
          email: formData.get("email") as string || null,
          phone: formData.get("phone") as string || null,
        }
        await updateCustomer(id, customerData, eventContext)
        return withAuthHeaders(redirect("/customers"), headers)
      }
      case "delete": {
        const id = String(formData.get("id") ?? "")
        await archiveCustomer(id, eventContext)
        return withAuthHeaders(redirect("/customers"), headers)
      }
    }
    return withAuthHeaders(redirect("/customers"), headers)
  } catch (error) {
    return withAuthHeaders(json({ error: (error as Error).message }, { status: 400 }), headers)
  }
}

export default function Customers() {
  const { customers, sortBy, canViewCutover, canMerge } = useLoaderData<typeof loader>()

  const fetcher = useFetcher()
  const navigate = useNavigate()
  const [searchParams] = useSearchParams()
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [editingCustomer, setEditingCustomer] = useState<Customer | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [customerType, setCustomerType] = useState<"business" | "individual">("business")
  const [view, setView] = useViewToggle("customers-view")

  const filteredCustomers = customers.filter((customer: Customer) =>
    customer.displayName.toLowerCase().includes(searchQuery.toLowerCase()) ||
    customer.email?.toLowerCase().includes(searchQuery.toLowerCase()) ||
    customer.phone?.includes(searchQuery)
  )

  const handleAdd = () => {
    setEditingCustomer(null)
    setCustomerType("business")
    setIsModalOpen(true)
  }

  const handleCloseModal = () => {
    setIsModalOpen(false)
    setEditingCustomer(null)
  }

  const handleDelete = (customer: Customer) => {
    if (confirm(`Are you sure you want to archive ${customer.displayName}? This will hide them from the list.`)) {
      fetcher.submit(
        { intent: "delete", id: customer.id.toString() },
        { method: "post" }
      )
    }
  }

  const handleSortChange = (nextSortBy: string) => {
    const nextSearchParams = new URLSearchParams(searchParams)
    nextSearchParams.set("sort", nextSortBy)
    navigate(`/customers?${nextSearchParams.toString()}`)
  }

  const formatDate = (date: Date | string) => {
    const dateObj = typeof date === 'string' ? new Date(date) : date
    return dateObj.toLocaleDateString("en-US", {
      timeZone: APP_TIMEZONE,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    })
  }

  const archiveIcon = <Archive className="w-[18px] h-[18px]" />

  return (
    <>
      <ListPage
        title="Customers"
        count={filteredCustomers.length}
        addLabel="Add Customer"
        onAdd={handleAdd}
        query={searchQuery}
        onSearch={setSearchQuery}
        view={view}
        onViewChange={setView}
        breadcrumbAction={canViewCutover && (
          <Link to="/cutover" className="hover:underline">Cutover status</Link>
        )}
        controls={
          <>
            <label className="flex items-center gap-2">
              <ArrowUpDown aria-hidden="true" size={15} />
              <select
                id="customer-sort"
                aria-label="Sort customers"
                value={sortBy}
                onChange={(event) => handleSortChange(event.target.value)}
                className="h-[38px] rounded-md border border-gray-300 bg-white pl-2 pr-1 focus:outline-blue-500 dark:border-gray-600 dark:bg-gray-800"
              >
                <option value="default">Newest first</option>
                <option value="recentOrders">Recent orders</option>
                <option value="recentQuotes">Recent quotes</option>
                <option value="name">Name (A-Z)</option>
              </select>
            </label>
            {canMerge && (
              <Link to="/customers/merge" className="whitespace-nowrap py-2 hover:underline">
                Find duplicates
              </Link>
            )}
          </>
        }
      >
        <DataTable<Customer>
          data={filteredCustomers}
          viewMode={view}
          getRowKey={(customer) => customer.id}
          rowLinkHref={(customer) => `/customers/${customer.id}`}
          emptyMessage={
            searchQuery
              ? "No customers found matching your search."
              : "No customers found. Add one to get started."
          }
          columns={[
            {
              key: "name",
              header: "Name",
              render: (customer) => (
                <Link
                  to={`/customers/${customer.id}`}
                  onClick={(e) => e.stopPropagation()}
                  className="font-medium text-blue-600 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300 hover:underline"
                >
                  {customer.displayName}
                </Link>
              ),
            },
            {
              key: "email",
              header: "Email",
              render: (customer) => customer.email || "--",
            },
            {
              key: "phone",
              header: "Phone",
              render: (customer) => customer.phone || "--",
            },
            {
              key: "created",
              header: "Created",
              render: (customer) => formatDate(customer.createdAt),
            },
          ]}
          rowActions={[
            {
              label: "Archive",
              icon: archiveIcon,
              variant: "danger",
              onClick: (customer) => handleDelete(customer),
            },
          ]}
          cardRender={(customer) => (
            <>
              <div className={listCardStyles.header}>
                <div className={listCardStyles.title}>{customer.displayName}</div>
              </div>
              <div className="grid gap-3 [overflow-wrap:anywhere]">
                <div>
                  <div className={listCardStyles.label}>Email</div>
                  <div className={listCardStyles.value}>{customer.email || "--"}</div>
                </div>
                <div>
                  <div className={listCardStyles.label}>Phone</div>
                  <div className={listCardStyles.value}>{customer.phone || "--"}</div>
                </div>
                <div>
                  <div className={listCardStyles.label}>Created</div>
                  <div className={listCardStyles.value}>
                    {formatDate(customer.createdAt)}
                  </div>
                </div>
              </div>
            </>
          )}
        />
      </ListPage>

      <Modal
        isOpen={isModalOpen}
        onClose={handleCloseModal}
        title={editingCustomer ? 'Quick Edit' : 'Add Customer'}
      >
        <fetcher.Form method="post" onSubmit={handleCloseModal}>
          <input
            type="hidden"
            name="intent"
            value={editingCustomer ? "update" : "create"}
          />
          {editingCustomer && (
            <input type="hidden" name="id" value={editingCustomer.id} />
          )}

          {/* Quick edit keeps the simple interface */}
          {editingCustomer ? (
            <>
              <InputField
                label="Name"
                name="displayName"
                defaultValue={editingCustomer.displayName}
                required
              />

              <InputField
                label="Email"
                name="email"
                type="email"
                defaultValue={editingCustomer.email || ''}
              />

              <PhoneInputField
                label="Phone"
                name="phone"
                defaultValue={editingCustomer.phone || ''}
              />
            </>
          ) : (
            <>
              {/* Customer type selector for new customers */}
              <div className="mb-4">
                <div className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  Customer Type
                </div>
                <div className="flex gap-4">
                  <label className="flex items-center">
                    <input
                      type="radio"
                      name="customerType"
                      value="business"
                      checked={customerType === "business"}
                      onChange={() => setCustomerType("business")}
                      className="mr-2"
                    />
                    <span className="text-sm text-gray-700 dark:text-gray-300">Business</span>
                  </label>
                  <label className="flex items-center">
                    <input
                      type="radio"
                      name="customerType"
                      value="individual"
                      checked={customerType === "individual"}
                      onChange={() => setCustomerType("individual")}
                      className="mr-2"
                    />
                    <span className="text-sm text-gray-700 dark:text-gray-300">Individual</span>
                  </label>
                </div>
              </div>

              {customerType === "business" ? (
                <>
                  <InputField
                    label="Company Name"
                    name="companyName"
                    required
                  />

                  <InputField
                    label="Contact Person (optional)"
                    name="contactName"
                  />
                </>
              ) : (
                <>
                  <InputField
                    label="Customer Name"
                    name="contactName"
                    required
                  />
                </>
              )}

              <InputField
                label="Email"
                name="email"
                type="email"
              />

              <PhoneInputField
                label="Phone"
                name="phone"
              />

              <p className="text-xs text-gray-500 dark:text-gray-400 mt-2">
                Additional details like addresses and payment terms can be added after creation.
              </p>
            </>
          )}

          <div className="flex gap-3 justify-end mt-6">
            <Button type="button" variant="secondary" onClick={handleCloseModal}>
              Cancel
            </Button>
            <Button type="submit">
              {editingCustomer ? 'Update' : 'Create'} Customer
            </Button>
          </div>
        </fetcher.Form>
      </Modal>
    </>
  )
}
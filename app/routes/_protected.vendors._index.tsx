import { APP_TIMEZONE } from "~/lib/business-days";
import { Archive, Search } from "lucide-react"
import { listVendorCandidates } from "~/lib/organizations/accounts.server"
import { isUnlocked } from "~/lib/organizations/gate.server";
import { json, redirect } from "@remix-run/node"
import { useLoaderData, useFetcher, Link } from "@remix-run/react"
import { useState } from "react"
import type { ActionFunctionArgs, LoaderFunctionArgs } from "@remix-run/node"

import { getVendor, getVendors, createVendor, updateVendor, archiveVendor } from "~/lib/vendors"
import type { Vendor, VendorInput, VendorEventContext } from "~/lib/vendors"
import { requireAuth, withAuthHeaders } from "~/lib/auth.server"

import Button from "~/components/shared/Button"
import Modal from "~/components/shared/Modal"
import ViewToggle, { useViewToggle } from "~/components/shared/ViewToggle"
import { DataTable } from "~/components/shared/DataTable"
import { InputField, TextareaField, PhoneInputField } from "~/components/shared/FormField"
import { listCardStyles } from "~/utils/tw-styles"

export async function loader({ request }: LoaderFunctionArgs) {
  const { user, userDetails, headers } = await requireAuth(request)
  const unlocked = await isUnlocked()
  
  try {
    const [vendors, candidates] = await Promise.all([getVendors(), unlocked ? listVendorCandidates() : []])

    return withAuthHeaders(
      json({ vendors, candidates, user, userDetails, unlocked }),
      headers
    )
  } catch (error) {
    console.error("Vendors loader error:", error)
    return withAuthHeaders(
      json({ vendors: [], candidates: [], user, userDetails, unlocked }),
      headers
    )
  }
}

export async function action({ request }: ActionFunctionArgs) {
  const { user, userDetails, headers } = await requireAuth(request)
  const formData = await request.formData()
  const intent = formData.get("intent")

  const eventContext: VendorEventContext = {
    userId: user?.id,
    userEmail: user?.email || userDetails?.name || undefined,
  }

  try {
    switch (intent) {
      case "createFromCustomer": {
        if (!await isUnlocked()) return withAuthHeaders(json({ error: "Locked until Unlock" }, { status: 409 }), headers)
        const fromCustomerId = String(formData.get("customerId") ?? "")
        if (!fromCustomerId) return withAuthHeaders(json({ error: "Choose a customer." }, { status: 400 }), headers)
        try {
          const vendor = await createVendor({}, eventContext, { fromCustomerId })
          return withAuthHeaders(redirect(`/vendors/${vendor.id}`), headers)
        } catch (error) {
          console.error("Could not add vendor from customer", error)
          return withAuthHeaders(json({ error: "Could not add this vendor. Check that the customer is still active and has no vendor account." }, { status: 409 }), headers)
        }
      }
      case "create": {
        const companyName = formData.get("companyName") as string || null
        const contactName = formData.get("contactName") as string || null

        // Auto-generate displayName: prefer companyName, fallback to contactName
        const displayName = companyName || contactName || "Unnamed Vendor"

        const vendorData: VendorInput = {
          displayName,
          companyName,
          contactName,
          email: formData.get("email") as string || null,
          phone: formData.get("phone") as string || null,
          address: formData.get("address") as string || null,
          notes: formData.get("notes") as string || null,
          discordId: formData.get("discordId") as string || null,
        }
        const newVendor = await createVendor(vendorData, eventContext)
        return withAuthHeaders(redirect(`/vendors/${newVendor.id}`), headers)
      }
      case "update": {
        const id = String(formData.get("id") ?? "")
        const displayName = formData.get("displayName") as string
        const companyName = formData.get("companyName") as string || null
        // A business has one name, shown in both fields: the one that was edited wins.
        const onlyDisplayNameChanged =
          !!displayName && !!companyName && companyName === (await getVendor(id))?.companyName
        const vendorData: Partial<VendorInput> = {
          displayName,
          companyName: onlyDisplayNameChanged ? displayName : companyName,
          contactName: formData.get("contactName") as string || null,
          email: formData.get("email") as string || null,
          phone: formData.get("phone") as string || null,
          address: formData.get("address") as string || null,
          notes: formData.get("notes") as string || null,
          discordId: formData.get("discordId") as string || null,
        }
        await updateVendor(id, vendorData, eventContext)
        return withAuthHeaders(redirect("/vendors"), headers)
      }
      case "delete": {
        const id = String(formData.get("id") ?? "")
        await archiveVendor(id, eventContext)
        return withAuthHeaders(redirect("/vendors"), headers)
      }
    }
    return withAuthHeaders(redirect("/vendors"), headers)
  } catch (error) {
    return withAuthHeaders(json({ error: (error as Error).message }, { status: 400 }), headers)
  }
}

function companyKey(name: string) {
  return name.trim().replace(/\s+/g, " ").toLowerCase()
}

function VendorFromCustomer({ candidates, initialName, initialId, onCancel }: {
  initialId: string
  initialName: string
  candidates: Awaited<ReturnType<typeof listVendorCandidates>>
  onCancel: () => void
}) {
  const fetcher = useFetcher<typeof action>()
  const [query, setQuery] = useState(initialName)
  const [selected, setSelected] = useState(initialId)
  const pending = fetcher.state !== "idle"
  const matches = candidates.filter(({ name, contact, email }) =>
    companyKey([name, contact, email].join(" ")).includes(companyKey(query))
  )
  return (
    <fetcher.Form method="post" className="space-y-4">
      <input type="hidden" name="intent" value="createFromCustomer" />
      <input type="search" aria-label="Search customers" placeholder="Search by name, contact or email"
        className="w-full rounded-md border border-gray-300 p-2 text-sm dark:border-gray-600 dark:bg-gray-900"
        value={query} onChange={event => { setQuery(event.target.value); setSelected("") }} />
      <fieldset disabled={pending} className="max-h-[36vh] overflow-auto rounded-md border border-gray-200 dark:border-gray-600">
        <legend className="sr-only">Choose a customer</legend>
        {matches.map(({ id, name, contact, email }) => (
          <label key={id} className="flex cursor-pointer items-center gap-3 border-b border-gray-200 p-3 last:border-0 hover:bg-gray-50 has-[:checked]:bg-blue-50 dark:border-gray-600 dark:hover:bg-gray-700 dark:has-[:checked]:bg-blue-950">
            <input type="radio" name="customerId" value={id} required checked={selected === id} onChange={() => setSelected(id)} />
            <span className="min-w-0 text-sm [overflow-wrap:anywhere]">
              <strong className="block">{name}</strong>
              {contact && contact !== name && <span className="block">{contact}</span>}
              <span className="text-gray-600 dark:text-gray-300">{email || (!contact && id)}</span>
            </span>
          </label>
        ))}
        {!matches.length && <p className="p-4 text-sm">{candidates.length ? "No matching customers." : "No eligible customers."}</p>}
      </fieldset>
      {fetcher.data?.error && <p role="alert" className="text-sm text-red-600 dark:text-red-300">{fetcher.data.error}</p>}
      <div className="flex justify-end gap-3">
        <Button type="button" variant="secondary" onClick={onCancel}>Cancel</Button>
        <Button type="submit" disabled={!selected || pending} className="disabled:opacity-50">{pending ? "Creating..." : "Create Vendor"}</Button>
      </div>
    </fetcher.Form>
  )
}

export default function Vendors() {
  const { vendors, candidates: loadedCandidates, userDetails, unlocked } = useLoaderData<typeof loader>()
  const candidates: Awaited<ReturnType<typeof listVendorCandidates>> = loadedCandidates
  const canMerge = unlocked && (userDetails?.role === "Admin" || userDetails?.role === "Dev")
  const fetcher = useFetcher()
  const [isModalOpen, setIsModalOpen] = useState(false)
  const [editingVendor, setEditingVendor] = useState<Vendor | null>(null)
  const [searchQuery, setSearchQuery] = useState("")
  const [matchedId, setMatchedId] = useState("")
  const [companyName, setCompanyName] = useState("")
  const matchingCustomers = companyKey(companyName)
    ? candidates.filter(customer => companyKey(customer.name) === companyKey(companyName))
    : []
  const [fromCustomer, setFromCustomer] = useState(false)
  const [vendorType, setVendorType] = useState<"business" | "individual">("business")
  const [view, setView] = useViewToggle("vendors-view")

  const filteredVendors = vendors.filter((vendor: Vendor) =>
    vendor.displayName.toLowerCase().includes(searchQuery.toLowerCase()) ||
    vendor.companyName?.toLowerCase().includes(searchQuery.toLowerCase()) ||
    vendor.contactName?.toLowerCase().includes(searchQuery.toLowerCase()) ||
    vendor.email?.toLowerCase().includes(searchQuery.toLowerCase())
  )

  const handleAdd = () => {
    setEditingVendor(null)
    setCompanyName("")
    setFromCustomer(false)
    setVendorType("business")
    setIsModalOpen(true)
  }

  const handleCloseModal = () => {
    setIsModalOpen(false)
    setEditingVendor(null)
  }

  const handleDelete = (vendor: Vendor) => {
    if (confirm(`Are you sure you want to archive ${vendor.displayName}? This will hide them from the list.`)) {
      fetcher.submit(
        { intent: "delete", id: vendor.id.toString() },
        { method: "post" }
      )
    }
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
    <div className="max-w-[1920px] mx-auto">
      <div className="px-4 sm:px-6 lg:px-10 py-4 [&_table]:text-sm [&_td]:px-3 [&_th]:px-3">
        <header className="mb-4 flex flex-wrap items-center gap-3 lg:flex-nowrap">
          <h1 className="mr-auto shrink-0 text-xl font-semibold sm:text-2xl">
            Vendors <span className="text-gray-500 dark:text-gray-400">({filteredVendors.length})</span>
          </h1>
          <div className="order-last flex w-full min-w-0 items-center gap-3 lg:order-none lg:w-auto">
            <div className="relative min-w-0 flex-1 lg:w-56">
              <Search aria-hidden="true" className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-gray-500 dark:text-gray-400" />
              <input
                type="search"
                aria-label="Search vendors"
                placeholder="Search vendors"
                value={searchQuery}
                onChange={(event) => setSearchQuery(event.target.value)}
                className="w-full rounded-md border border-gray-300 bg-white py-2 pl-9 pr-3 text-sm placeholder:text-gray-500 focus:border-blue-500 focus:outline-none focus:ring-1 focus:ring-blue-500 dark:border-gray-600 dark:bg-gray-800 dark:placeholder:text-gray-400"
              />
            </div>
            <ViewToggle view={view} onChange={setView} />
            {canMerge && (
              <Link
                to="/customers/merge?scope=vendors"
                className="whitespace-nowrap py-2 text-sm font-medium text-gray-600 hover:underline dark:text-gray-300"
              >
                Find duplicates
              </Link>
            )}
          </div>
          <Button onClick={handleAdd} size="sm" className="min-h-[38px] shrink-0">Add Vendor</Button>
        </header>

        <DataTable<Vendor>
          data={filteredVendors}
          viewMode={view}
          getRowKey={(vendor) => vendor.id}
          rowLinkHref={(vendor) => `/vendors/${vendor.id}`}
          emptyMessage={
            searchQuery
              ? "No vendors found matching your search."
              : "No vendors found. Add one to get started."
          }
          columns={[
            {
              key: "displayName",
              header: "Name",
              render: (vendor) => (
                <Link
                  to={`/vendors/${vendor.id}`}
                  onClick={(e) => e.stopPropagation()}
                  className="font-medium text-blue-600 hover:text-blue-800 dark:text-blue-400 dark:hover:text-blue-300 hover:underline"
                >
                  {vendor.displayName}
                </Link>
              ),
            },
            {
              key: "company",
              header: "Company",
              render: (vendor) => vendor.companyName || "--",
            },
            {
              key: "contact",
              header: "Contact",
              render: (vendor) => vendor.contactName || "--",
            },
            {
              key: "email",
              header: "Email",
              render: (vendor) => <span className="block max-w-80 break-words">{vendor.email || "--"}</span>,
            },
            {
              key: "phone",
              header: "Phone",
              render: (vendor) => <span className="whitespace-nowrap">{vendor.phone || "--"}</span>,
            },
            {
              key: "created",
              header: "Created",
              render: (vendor) => formatDate(vendor.createdAt),
            },
          ]}
          rowActions={[
            {
              label: "Archive",
              icon: archiveIcon,
              variant: "danger",
              onClick: (vendor) => handleDelete(vendor),
            },
          ]}
          cardRender={(vendor) => (
            <>
              <div className={listCardStyles.header}>
                <div className={listCardStyles.title}>{vendor.displayName}</div>
              </div>
              <div className="grid gap-3 [overflow-wrap:anywhere]">
                <div>
                  <div className={listCardStyles.label}>Company</div>
                  <div className={listCardStyles.value}>
                    {vendor.companyName || "--"}
                  </div>
                </div>
                <div>
                  <div className={listCardStyles.label}>Contact</div>
                  <div className={listCardStyles.value}>
                    {vendor.contactName || "--"}
                  </div>
                </div>
                <div>
                  <div className={listCardStyles.label}>Email</div>
                  <div className={listCardStyles.value}>{vendor.email || "--"}</div>
                </div>
                <div>
                  <div className={listCardStyles.label}>Phone</div>
                  <div className={listCardStyles.value}>{vendor.phone || "--"}</div>
                </div>
              </div>
            </>
          )}
        />
      </div>

      <Modal
        isOpen={isModalOpen}
        onClose={handleCloseModal}
        title={editingVendor ? 'Quick Edit' : 'Add Vendor'}
      >
        {unlocked && !editingVendor && (
          <div className="mb-4 flex rounded-lg bg-gray-100 p-1 dark:bg-gray-900">
            {["New vendor", "From customer"].map((label, index) => (
              <button key={label} type="button" aria-pressed={fromCustomer === (index === 1)}
                className="flex-1 rounded-md px-2 py-2 text-sm font-semibold text-gray-600 aria-pressed:bg-white aria-pressed:text-gray-900 aria-pressed:shadow-sm dark:text-gray-300 dark:aria-pressed:bg-gray-700 dark:aria-pressed:text-white"
                onClick={() => { setMatchedId(""); setFromCustomer(index === 1) }}>{label}</button>
            ))}
          </div>
        )}
        {unlocked && !editingVendor && fromCustomer && (
          <VendorFromCustomer initialId={matchedId} initialName={matchedId ? companyName : ""} candidates={candidates.filter(customer => !customer.vendorId)} onCancel={handleCloseModal} />
        )}
        <fetcher.Form hidden={fromCustomer && !editingVendor} method="post" onSubmit={handleCloseModal}>
          <input
            type="hidden"
            name="intent"
            value={editingVendor ? "update" : "create"}
          />
          {editingVendor && (
            <input type="hidden" name="id" value={editingVendor.id} />
          )}

          {/* Quick edit keeps the simple interface */}
          {editingVendor ? (
            <>
              <div className="grid grid-cols-2 gap-4">
                <InputField
                  label="Display Name"
                  name="displayName"
                  defaultValue={editingVendor.displayName}
                  required
                />

                <InputField
                  label="Company Name"
                  name="companyName"
                  defaultValue={editingVendor.companyName || ''}
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <InputField
                  label="Contact Name"
                  name="contactName"
                  defaultValue={editingVendor.contactName || ''}
                />

                <InputField
                  label="Email"
                  name="email"
                  type="email"
                  defaultValue={editingVendor.email || ''}
                />
              </div>

              <div className="grid grid-cols-2 gap-4">
                <PhoneInputField
                  label="Phone"
                  name="phone"
                  defaultValue={editingVendor.phone || ''}
                />

                <InputField
                  label="Discord ID"
                  name="discordId"
                  defaultValue={editingVendor.discordId || ''}
                />
              </div>

              <TextareaField
                label="Address"
                name="address"
                defaultValue={editingVendor.address || ''}
              />

              <TextareaField
                label="Notes"
                name="notes"
                defaultValue={editingVendor.notes || ''}
              />
            </>
          ) : (
            <>
              {/* Vendor type selector for new vendors */}
              <div className="mb-4">
                <div className="block text-sm font-medium text-gray-700 dark:text-gray-300 mb-2">
                  Vendor Type
                </div>
                <div className="flex gap-4">
                  <label className="flex items-center">
                    <input
                      type="radio"
                      name="vendorType"
                      value="business"
                      checked={vendorType === "business"}
                      onChange={() => setVendorType("business")}
                      className="mr-2"
                    />
                    <span className="text-sm text-gray-700 dark:text-gray-300">Business</span>
                  </label>
                  <label className="flex items-center">
                    <input
                      type="radio"
                      name="vendorType"
                      value="individual"
                      checked={vendorType === "individual"}
                      onChange={() => setVendorType("individual")}
                      className="mr-2"
                    />
                    <span className="text-sm text-gray-700 dark:text-gray-300">Individual</span>
                  </label>
                </div>
              </div>

              {vendorType === "business" ? (
                <>
                  <InputField
                    label="Company Name"
                    name="companyName"
                    value={companyName}
                    onChange={event => setCompanyName(event.target.value)}
                    required
                  />
                  {matchingCustomers.length > 0 && (
                    <div role="status" className="mb-4 space-y-2 rounded-md bg-blue-50 p-3 text-sm dark:bg-blue-950">
                      <strong>Existing customer found</strong>
                      {matchingCustomers.map(customer => (
                        <div key={customer.id} className="flex flex-wrap items-center justify-between gap-2">
                          <span className="min-w-0 [overflow-wrap:anywhere]">{[customer.contact, customer.email].filter(Boolean).join(" · ") || customer.name}</span>
                          {customer.vendorId ? (
                            <Link className="underline" to={`/vendors/${customer.vendorId}`}>View vendor</Link>
                          ) : (
                            <Button type="button" variant="secondary" size="sm" onClick={() => { setMatchedId(customer.id); setFromCustomer(true) }}>Use customer</Button>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  <InputField
                    label="Contact Person (optional)"
                    name="contactName"
                  />
                </>
              ) : (
                <>
                  <InputField
                    label="Vendor Name"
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

              <InputField
                label="Discord ID"
                name="discordId"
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
              {editingVendor ? 'Update' : 'Create'} Vendor
            </Button>
          </div>
        </fetcher.Form>
      </Modal>
    </div>
  )
}

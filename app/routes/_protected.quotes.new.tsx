import { randomUUID } from "node:crypto";
import { loadTransactionAddresses } from "~/lib/transaction-addresses.server";
import { isUuid } from "~/lib/organizations/types";
import { json, unstable_parseMultipartFormData, type ActionFunctionArgs, type LoaderFunctionArgs, type UploadHandler } from "@remix-run/node";
import { requireAuth, withAuthHeaders } from "~/lib/auth.server";
import { createQuoteWithParts, newPartsProblem, type NewQuotePart, type QuoteInput, type QuoteEventContext } from "~/lib/quotes";
import { parseQuantity } from "~/lib/quote-detail/line-item-form";
import { createCustomer, getCustomers, getCustomer } from "~/lib/customers";
import { createEvent } from "~/lib/events";
import { isOutboundEmailEnabled } from "~/lib/featureFlags";
import { enqueueQuoteReceivedUserEmail } from "~/lib/email/enqueue-quote-received-email.server";
import { loadManualQuoteReceivedEmailUiState } from "~/lib/email/quote-received-email-readiness.server";
import { useLoaderData, useNavigate, useRouteError, isRouteErrorResponse } from "@remix-run/react";
import Breadcrumbs from "~/components/Breadcrumbs";
import NewQuoteModal from "~/components/quotes/NewQuoteModal";
import { useState } from "react";

export async function loader({ request }: LoaderFunctionArgs) {
  const { user, userDetails, headers } = await requireAuth(request);

  const customers = await getCustomers();
  const {
    outboundEmailEnabled,
    quoteManualReceivedTemplateConfigured,
  } = await loadManualQuoteReceivedEmailUiState();

  return withAuthHeaders(
    json({
      user,
      userDetails,
      customers,
      outboundEmailEnabled,
      quoteManualReceivedTemplateConfigured,
    }),
    headers
  );
}

export async function action({ request }: ActionFunctionArgs) {
  const { user, userDetails } = await requireAuth(request);

  try {
    const files = new Map<string, { buffer: Buffer; fileName: string }>();

    const uploadHandler: UploadHandler = async ({ filename, data }) => {
      if (!filename || !data) {
        if (data && typeof data !== 'string') {
          const chunks = [];
          for await (const chunk of data) {
            chunks.push(chunk);
          }
          return Buffer.concat(chunks).toString('utf-8');
        }
        return data || "";
      }

      let buffer: Buffer;
      if (data instanceof Buffer) {
        buffer = data;
      } else {
        const chunks = [];
        for await (const chunk of data) {
          chunks.push(chunk);
        }
        buffer = Buffer.concat(chunks);
      }

      const fileKey = randomUUID();
      files.set(fileKey, { buffer, fileName: filename });
      return fileKey;
    };

    const formData = await unstable_parseMultipartFormData(request, uploadHandler);

    const context: QuoteEventContext = {
      userId: user?.id,
      userEmail: user?.email || userDetails?.name || undefined,
    };

    let partCount = parseInt(String(formData.get("partsCount") ?? ""), 10);
    if (Number.isNaN(partCount)) {
      partCount = Array.from(formData.keys()).filter(
        (key) => key.startsWith("parts[") && key.includes("][file]")
      ).length;
    }

    const partsData: NewQuotePart[] = [];
    for (let i = 0; i < partCount; i++) {
      const fileKey = formData.get(`parts[${i}][file]`) as string | null;
      const file = fileKey ? files.get(fileKey) : undefined;

      const drawings: Array<{ buffer: Buffer; fileName: string }> = [];
      let drawingIndex = 0;
      while (formData.get(`parts[${i}][drawings][${drawingIndex}]`)) {
        const drawingKey = formData.get(
          `parts[${i}][drawings][${drawingIndex}]`
        ) as string;
        const drawing = files.get(drawingKey);
        if (drawing) {
          drawings.push(drawing);
        }
        drawingIndex++;
      }

      const modeRaw = formData.get(`parts[${i}][mode]`) as string | null;
      const mode:
        | "cad"
        | "drawing_only"
        | "cad_with_drawings"
        | undefined =
        modeRaw === "drawing_only" ||
        modeRaw === "cad_with_drawings" ||
        modeRaw === "cad"
          ? modeRaw
          : undefined;
      const quantityRaw = String(formData.get(`parts[${i}][quantity]`) ?? "").trim();

      partsData.push({
        file: file?.buffer,
        fileName: file?.fileName,
        partName: formData.get(`parts[${i}][name]`) as string,
        material: formData.get(`parts[${i}][material]`) as string,
        tolerances: formData.get(`parts[${i}][tolerances]`) as string,
        surfaceFinish: formData.get(`parts[${i}][surfaceFinish]`) as string,
        quantity: quantityRaw ? (parseQuantity(quantityRaw) ?? 0) : 1,
        notes: formData.get(`parts[${i}][notes]`) as string,
        drawings: drawings.length > 0 ? drawings : undefined,
        mode,
      });
    }

    // Before the customer is created, so that trying again does not make two.
    const problem = newPartsProblem(partsData);
    if (problem) return json({ error: problem }, { status: 400 });

    let customerId: string;
    const shouldCreateCustomer = formData.get("createCustomer") === "true";

    if (shouldCreateCustomer) {
      const customerData = {
        displayName: formData.get("customerName") as string,
        email: formData.get("customerEmail") as string,
        phone: formData.get("customerPhone") as string || null
      };

      if (!customerData.displayName || !customerData.email) {
        throw new Error("Customer name and email are required");
      }

      const newCustomer = await createCustomer(customerData);
      if (!newCustomer?.id) {
        throw new Error("Failed to create customer");
      }

      customerId = newCustomer.id;

      await createEvent({
        eventCategory: "system",
        eventType: "customer_created",
        entityType: "customer",
        entityId: customerId,
        title: "Customer Created",
        description: `Customer ${newCustomer.displayName} created from quote`,
        metadata: {
          customerName: newCustomer.displayName,
          createdFrom: "quote_creation"
        },
        userId: user?.id,
        userEmail: user?.email || userDetails?.name,
      });
    } else {
      const idString = formData.get("customerId") as string;
      if (!idString) throw new Error("Customer ID is required");
      if (!isUuid(idString)) throw new Error("Invalid customer ID");
      customerId = idString;
    }

    const quoteData: QuoteInput = {
      customerAccountId: customerId,
      vendorAccountId: null,
      status: "RFQ",
      expirationDays: 14,
      createdById: user?.id,
    };

    const result =await createQuoteWithParts(quoteData, partsData, context);

    if (!result.success) {
      return json(
        { error: result.error || "Failed to create quote" },
        { status: 400 }
      );
    }

    const sendQuoteReceivedEmail =
      formData.get("sendQuoteReceivedEmail") === "true";
    const quoteReceivedIdempotencyKey = (
      formData.get("quoteReceivedIdempotencyKey") as string
    )?.trim();
    let emailWarning: string | undefined;
    if (sendQuoteReceivedEmail && result.quoteId) {
      try {
        const customer = await getCustomer(customerId);
        if (!customer?.email?.trim()) {
          emailWarning =
            "Customer has no email address; acknowledgment was not sent.";
        } else if (!(await isOutboundEmailEnabled())) {
          emailWarning =
            "Outbound email is disabled; acknowledgment was not sent.";
        } else if (!quoteReceivedIdempotencyKey) {
          emailWarning =
            "Missing send idempotency key; acknowledgment was not sent.";
        } else {
          const enqueueResult = await enqueueQuoteReceivedUserEmail({
            auth: { user, userDetails },
            quoteId: result.quoteId,
            idempotencyKey: quoteReceivedIdempotencyKey,
          });
          if (!enqueueResult.ok) {
            emailWarning = enqueueResult.error;
          }
        }
      } catch (error) {
        console.error("Quote received acknowledgment failed after create:", error);
        emailWarning =
          "Quote was created, but the acknowledgment email could not be sent.";
      }
    }

    // The quote is already committed. A failed review lookup must never invite a duplicate submission.
    let reviewQuoteId: number | undefined;
    if (result.quoteId) {
      try {
        const addresses = await loadTransactionAddresses("quote", result.quoteId);
        if (addresses?.reviews.length) reviewQuoteId = result.quoteId;
      } catch (error) {
        console.error("Unable to check address reviews after quote creation", error);
        reviewQuoteId = result.quoteId;
      }
    }
    return json({
      success: true,
      reviewQuoteId,
      quoteId: result.quoteId,
      emailWarning,
    });
  } catch (error) {
    console.error("Error creating quote with parts:", error);
    const message =
      error instanceof Error ? error.message : "Failed to create quote";
    return json({ error: message }, { status: 500 });
  }
}

export default function NewQuotePage() {
  const {
    customers,
    outboundEmailEnabled,
    quoteManualReceivedTemplateConfigured,
  } = useLoaderData<typeof loader>();
  const navigate = useNavigate();
  const [isModalOpen, setIsModalOpen] = useState(true);

  const handleClose = () => {
    setIsModalOpen(false);
    navigate("/quotes");
  };

  const handleSuccess = (reviewQuoteId?: number) => {
    navigate(reviewQuoteId ? `/quotes/${reviewQuoteId}` : "/quotes");
  };

  const breadcrumbItems = [
    { label: "Quotes", href: "/quotes" },
    { label: "New Quote", href: "/quotes/new" }
  ];

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900">
      <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <Breadcrumbs items={breadcrumbItems} />

      <NewQuoteModal
        isOpen={isModalOpen}
        onClose={handleClose}
        customers={customers}
        onSuccess={handleSuccess}
        outboundEmailEnabled={outboundEmailEnabled}
        quoteManualReceivedTemplateConfigured={
          quoteManualReceivedTemplateConfigured
        }
      />
      </div>
    </div>
  );
}

export function ErrorBoundary() {
  const error = useRouteError();

  if (isRouteErrorResponse(error)) {
    return (
      <div className="min-h-screen bg-gray-50 dark:bg-gray-900 flex items-center justify-center px-4">
        <div className="max-w-md w-full bg-white dark:bg-gray-800 rounded-lg shadow-lg p-6">
          <h1 className="text-2xl font-bold text-red-600 dark:text-red-400 mb-2">
            {error.status} {error.statusText}
          </h1>
          <p className="text-gray-600 dark:text-gray-400 mb-4">
            {error.data || "An error occurred while creating the quote."}
          </p>
          <a
            href="/quotes"
            className="inline-block px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700"
          >
            Back to Quotes
          </a>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gray-50 dark:bg-gray-900 flex items-center justify-center px-4">
      <div className="max-w-md w-full bg-white dark:bg-gray-800 rounded-lg shadow-lg p-6">
        <h1 className="text-2xl font-bold text-red-600 dark:text-red-400 mb-2">
          Unexpected Error
        </h1>
        <p className="text-gray-600 dark:text-gray-400 mb-4">
          {error instanceof Error ? error.message : "An unexpected error occurred while creating the quote."}
        </p>
        <a
          href="/quotes"
          className="inline-block px-4 py-2 bg-blue-600 text-white rounded hover:bg-blue-700"
        >
          Back to Quotes
        </a>
      </div>
    </div>
  );
}
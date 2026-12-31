// @vitest-environment happy-dom
import "@testing-library/jest-dom/vitest";
import {
  fireEvent,
  render,
  screen,
  within,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  MemoryRouter,
  createMemoryRouter,
  redirect,
  RouterProvider,
  useLoaderData,
} from "react-router-dom";
import { expect, it, vi } from "vitest";
import { ThemeProvider } from "~/contexts/ThemeContext";
import type { VendorJob } from "~/lib/vendor-portal/types";
import { JobCard } from "./JobCard";
import { ErrorBoundary, Shell, useReservationRefresh } from "./shell";

vi.mock("./PartScene", () => ({
  default: ({ url }: { url: string }) => <div>{url}</div>,
}));
vi.mock("./drawing-pdf.client", () => ({
  openPdf: () => {
    const page = {
      pageNumber: 1,
      getViewport: () => ({ width: 800, height: 600 }),
      render: () => ({ promise: Promise.resolve(), cancel() {} }),
    };
    return {
      promise: Promise.resolve({ numPages: 1, getPage: async () => page }),
      destroy: async () => {},
    };
  },
}));

function renderShell(
  unread = 0,
  source: "staff" | "portal" = "staff",
  canSwitchAccount?: boolean,
) {
  render(
    <MemoryRouter>
      <ThemeProvider>
        <Shell
          vendor={{ id: "shop-a", name: "Shop A" }}
          source={source}
          profile={{ name: "Lee", email: "lee@example.org", canSwitchAccount }}
          view="board"
          unread={unread}
        >
          Job board
        </Shell>
      </ThemeProvider>
    </MemoryRouter>,
  );
  return screen.getByRole("button", { name: /Lee.*Shop A/ });
}

it("switches themes inside the account panel and saves the preference", async () => {
  const user = userEvent.setup();
  localStorage.setItem("theme-preference", "light");
  const chip = renderShell();
  expect(
    screen.queryByRole("button", { name: /Switch to .* mode/ }),
  ).toBeNull();
  await user.click(chip);
  await user.click(screen.getByRole("button", { name: "Switch to dark mode" }));
  expect(document.documentElement).toHaveClass("dark");
  expect(localStorage.getItem("theme-preference")).toBe("dark");
  expect(chip).toHaveAttribute("aria-expanded", "true");
  await user.click(
    screen.getByRole("button", { name: "Switch to light mode" }),
  );
  expect(document.documentElement).not.toHaveClass("dark");
  expect(localStorage.getItem("theme-preference")).toBe("light");
  localStorage.removeItem("theme-preference");
});

it("separates the signed-in profile, simulated shop, exit and logout", async () => {
  const user = userEvent.setup();
  const chip = renderShell();
  expect(screen.queryByText("Dev preview")).toBeNull();
  await user.click(chip);
  expect(screen.getByText("Dev preview")).toBeVisible();
  await user.click(screen.getByText("My profile"));
  expect(screen.getByText("lee@example.org")).toBeVisible();
  await user.click(screen.getByText("Vendor record"));
  expect(screen.getByText("shop-a")).toBeVisible();
  expect(screen.getByRole("link", { name: "Exit preview" })).toHaveAttribute(
    "href",
    "/vendors/shop-a",
  );
  const form = screen.getByRole("button", { name: "Log out" }).closest("form");
  expect(form).toHaveAttribute("method", "post");
  expect(form).toHaveAttribute("action", "/logout");
  await user.keyboard("{Escape}");
  expect(chip).toHaveFocus();
  expect(chip).toHaveAttribute("aria-expanded", "false");
});

it("shows a portal member account links and no preview controls", async () => {
  const user = userEvent.setup();
  const chip = renderShell(0, "portal", true);
  expect(chip).toHaveAccessibleName("Account for Lee, Shop A");
  await user.click(chip);
  expect(screen.getByRole("link", { name: "My profile" })).toHaveAttribute(
    "href",
    "/portal/profile",
  );
  expect(screen.getByRole("link", { name: "Switch account" })).toHaveAttribute(
    "href",
    "/portal/accounts",
  );
  expect(
    screen.getByRole("button", { name: "Log out" }).closest("form"),
  ).toHaveAttribute("action", "/portal/logout");
  expect(screen.queryByText(/preview|viewing as|shop-a/i)).toBeNull();
});

it("hides Switch account from a member with only one account", async () => {
  const user = userEvent.setup();
  await user.click(renderShell(0, "portal", false));
  expect(screen.getByRole("link", { name: "My profile" })).toBeVisible();
  expect(screen.getByRole("button", { name: "Log out" })).toBeVisible();
  expect(screen.queryByText("Switch account")).toBeNull();
});

it("replaces a job with the account picker link when a refresh is refused", async () => {
  let revoked = false;
  function Page() {
    useReservationRefresh(true);
    return <p>{useLoaderData() as string}</p>;
  }
  const router = createMemoryRouter([
    {
      path: "/",
      element: <Page />,
      errorElement: <ErrorBoundary />,
      loader: () => {
        if (revoked) throw new Response("Access unavailable", { status: 403 });
        return "Private job";
      },
    },
  ]);
  render(<RouterProvider router={router} />);
  expect(await screen.findByText("Private job")).toBeVisible();
  revoked = true;
  fireEvent.focus(window);
  expect(
    await screen.findByRole("link", { name: "Choose another account" }),
  ).toHaveAttribute("href", "/portal/accounts");
  expect(screen.queryByText("Private job")).toBeNull();
});

const job: VendorJob = {
  orderNumber: "SO-42",
  view: "board",
  status: "Open",
  vendorPay: null,
  dueDate: null,
  leadTime: null,
  nda: true,
  quantity: 6,
  parts: [
    {
      name: "Plate",
      quantity: 2,
      material: "Steel",
      tolerance: null,
      finishing: null,
      thumbnailId: "thumb-a",
      mesh: null,
      files: [],
    },
    {
      name: "Bracket",
      quantity: 4,
      material: "6061",
      tolerance: "±0.01",
      finishing: "Anodized",
      thumbnailId: "thumb-b",
      mesh: { id: "mesh-b", format: "glb" },
      files: [
        {
          kind: "drawing",
          id: "drawing-b",
          thumbnailId: "drawing-thumbnail-b",
        },
      ],
    },
  ],
};

function renderCard() {
  const router = createMemoryRouter([
    { path: "/", element: <JobCard job={job} accountId="shop-a" /> },
  ]);
  render(<RouterProvider router={router} />);
}

it.each(["current", "past"] as const)(
  "opens %s job details instead of expanding parts",
  async (view) => {
    const status = view === "past" ? "Delivered" : "In production";
    render(
      <MemoryRouter>
        <JobCard job={{ ...job, view, status }} accountId="shop-a" />
      </MemoryRouter>,
    );
    expect(screen.getByText(status)).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /Show parts|Dibs/ }),
    ).toBeNull();
    expect(screen.getByRole("link", { name: "View job" })).toHaveAttribute(
      "href",
      "/v/shop-a/jobs/SO-42",
    );
    expect(screen.queryByRole("link", { name: /Download ZIP/ })).toBeNull();
  },
);

it("links the unread badge to this shop's inbox", () => {
  renderShell(2);
  expect(
    screen.getByRole("link", { name: "Notifications, 2 unread" }),
  ).toHaveAttribute("href", "/v/shop-a/notifications");
});

it("flags a deadline and sends a question without moving the job", async () => {
  const user = userEvent.setup();
  const path = "/v/shop-a/jobs/SO-42";
  const submitted = vi.fn();
  const router = createMemoryRouter(
    [
      {
        path,
        element: (
          <JobCard
            accountId="shop-a"
            detail
            job={{
              ...job,
              view: "current",
              status: "Assigned",
              dueDate: "2026-12-25",
              deadline: "Due tomorrow",
            }}
            details={{ documents: [], tracking: [] }}
          />
        ),
        action: async ({ request }) => {
          submitted(Object.fromEntries(await request.formData()));
          return { sent: true };
        },
      },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  expect(screen.getByText("Due tomorrow")).toBeVisible();
  await user.click(screen.getByText("Contact Subtract"));
  await user.selectOptions(screen.getByRole("combobox"), "question");
  await user.type(screen.getByRole("textbox"), "Which revision?");
  await user.click(screen.getByRole("button", { name: "Send message" }));
  expect(await screen.findByText(/Replies will appear/)).toBeVisible();
  expect(submitted).toHaveBeenCalledWith({
    intent: "report",
    kind: "question",
    message: "Which revision?",
  });
});

it("selects several documents, removes files and submits tags for each remaining file", async () => {
  const user = userEvent.setup();
  const path = "/v/shop-a/jobs/SO-42";
  const submitted = vi.fn();
  const router = createMemoryRouter(
    [
      {
        path,
        element: (
          <JobCard
            accountId="shop-a"
            detail
            job={{ ...job, view: "current", status: "Assigned" }}
            details={{ documents: [], tracking: [] }}
          />
        ),
        action: async ({ request }) => {
          const data = await request.formData();
          submitted(
            data.get("intent"),
            data
              .getAll("files")
              .map((f) => (typeof f === "string" ? f : f.name)),
            data.getAll("tags"),
          );
          return { uploaded: 2 };
        },
      },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  expect(screen.queryByText("Purchase order unavailable")).toBeNull();
  const trigger = screen.getByRole("button", { name: "Upload documents" });
  await user.click(trigger);
  const dialog = within(screen.getByRole("dialog"));
  const submit = dialog.getByRole("button", { name: "Upload" });
  expect(submit).toBeDisabled();
  await user.upload(
    dialog.getByLabelText("Select documents"),
    ["A", "B", "C"].map(
      (letter) =>
        new File(["%PDF-"], letter + ".pdf", { type: "application/pdf" }),
    ),
  );
  await user.click(dialog.getByRole("button", { name: "Remove B.pdf" }));
  const tags = within(dialog.getByRole("group", { name: "Tags for A.pdf" }));
  await user.click(tags.getByText("Inspection report"));
  await user.click(tags.getByText("Material cert"));
  await user.click(
    within(dialog.getByRole("group", { name: "Tags for C.pdf" })).getByText(
      "Packing slip",
    ),
  );
  await user.click(submit);
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(submitted).toHaveBeenCalledWith(
    "upload-documents",
    ["A.pdf", "C.pdf"],
    [
      JSON.stringify(["Inspection report", "Material cert"]),
      JSON.stringify(["Packing slip"]),
    ],
  );
  await waitFor(() => expect(trigger).toHaveFocus());
});

it.each([
  ["Assigned", "Setup photo", "Start production"],
  ["In production", "Completed parts", "Start inspection"],
  ["In inspection", "Final part photo", "Generate packing slip"],
])(
  "requires the right evidence for %s and offers a rear camera",
  async (status, label, action) => {
    const router = createMemoryRouter([
      {
        path: "/",
        element: (
          <JobCard
            accountId="shop-a"
            detail
            job={{ ...job, view: "current", status }}
            details={{ documents: [], tracking: [] }}
          />
        ),
      },
    ]);
    render(<RouterProvider router={router} />);
    const row = within(screen.getByRole("group", { name: label }));
    expect(row.getByLabelText("Take photo for " + label)).toHaveAttribute(
      "capture",
      "environment",
    );
    expect(row.getByLabelText("Choose files for " + label)).toHaveAttribute(
      "multiple",
    );
    expect(screen.getByRole("button", { name: action })).toBeDisabled();
    expect(screen.queryByLabelText("Tracking number")).toBeNull();
    if (status === "In inspection") {
      expect(screen.getByText("Certificate of conformance")).toBeVisible();
      expect(screen.getByText("Inspection report")).toBeVisible();
    }
  },
);

it("shows documents and parts and moves a shipped job to read-only history", async () => {
  const user = userEvent.setup();
  const path = "/v/shop-a/jobs/SO-42";
  let shipped = false;
  const router = createMemoryRouter(
    [
      {
        path,
        loader: () => ({ shipped }),
        Component: function Detail() {
          const { shipped } = useLoaderData() as { shipped: boolean };
          return (
            <JobCard
              accountId="shop-a"
              detail
              job={{
                ...job,
                view: shipped ? "past" : "current",
                status: shipped ? "Shipped" : "Ready for shipping",
                packingSlipId: "slip",
              }}
              details={{
                shipTo: {
                  recipient: "Receiving Works",
                  address: {
                    line1: "12 Factory Road",
                    line2: "Dock 4",
                    city: "Salem",
                    state: "OR",
                    postalCode: "97301",
                  },
                },
                documents: [
                  { id: "po", name: "PO.pdf", isPO: true, previewable: true },
                ],
                tracking: shipped
                  ? [{ carrier: "UPS", number: "1Z42", name: null }]
                  : [],
              }}
            />
          );
        },
        action: async ({ request }) => {
          const data = await request.formData();
          expect(Object.fromEntries(data)).toMatchObject({
            intent: "advance",
            next: "Shipped",
            trackingNumber: "1Z42",
            carrier: "UPS",
          });
          shipped = true;
          return { success: true };
        },
      },
    ],
    { initialEntries: [path] },
  );
  render(<RouterProvider router={router} />);
  expect(
    await screen.findByRole("link", { name: "View Purchase order" }),
  ).toHaveAttribute("href", path + "/files/document-po?view=1");
  expect(
    screen.getByRole("link", { name: "Download Purchase order" }),
  ).toHaveAttribute("href", path + "/files/document-po");
  expect(screen.getByRole("link", { name: /Download ZIP/ })).toBeVisible();
  expect(
    within(screen.getByRole("list", { name: "Progress" })).getByText(
      "Ready for shipping",
    ),
  ).toHaveAttribute("aria-current", "step");
  expect(screen.queryByText("Moves this job to Past jobs.")).toBeNull();
  expect(
    screen.getByText(/Receiving Works 12 Factory Road Dock 4 Salem, OR 97301/),
  ).toBeVisible();
  expect(
    screen.getByRole("button", { name: /View drawing 1 for Bracket/ }),
  ).toBeVisible();
  await user.selectOptions(screen.getByLabelText("Carrier"), "UPS");
  await user.type(screen.getByLabelText("Tracking number"), "1Z42");
  await user.click(screen.getByRole("button", { name: "Mark shipped" }));
  expect(await screen.findByRole("link", { name: "1Z42" })).toBeVisible();
  expect(screen.getByText("Shipped")).toBeVisible();
  expect(screen.queryByText(/12 Factory Road/)).toBeNull();
  expect(screen.queryByRole("list", { name: "Progress" })).toBeNull();
  expect(
    screen.queryByRole("button", {
      name: /Mark shipped|Add package|Upload documents/,
    }),
  ).toBeNull();
});

// With a download attribute, the browser saves the sign-in page as a file when
// access has ended. The server marks real files as attachments instead.
it("lets the browser follow a refused download to sign-in", async () => {
  const user = userEvent.setup();
  const path = "/v/shop-a/jobs/SO-42";
  const [, part] = job.parts;
  const router = createMemoryRouter([
    {
      path: "/",
      element: (
        <JobCard
          accountId="shop-a"
          detail
          job={{
            ...job,
            view: "current",
            status: "Ready for shipping",
            packingSlipId: "slip",
            parts: [
              {
                ...part,
                files: [
                  { kind: "cad", id: "cad-a" },
                  { kind: "drawing", id: "drawing-a" },
                ],
              },
            ],
          }}
          details={{
            documents: [
              { id: "po", name: "PO.pdf", isPO: true, previewable: true },
              {
                id: "notes",
                name: "Notes.txt",
                isPO: false,
                previewable: false,
              },
            ],
            tracking: [],
          }}
        />
      ),
    },
  ]);
  render(<RouterProvider router={router} />);
  const expectPlainLinks = (scope: HTMLElement, hrefs: string[]) => {
    const links = within(scope).getAllByRole("link", { name: /^Download/ });
    expect(links.map((link) => link.getAttribute("href")).sort()).toEqual(
      hrefs.map((href) => path + href).sort(),
    );
    for (const link of links) {
      expect(link).not.toHaveAttribute("download");
      expect(link).not.toHaveAttribute("target");
    }
  };
  expectPlainLinks(document.body, [
    "/packet",
    "/files/document-slip",
    "/files/document-po",
    "/files/document-notes",
  ]);
  await user.click(
    screen.getAllByRole("button", { name: /View Bracket in 3D/ })[0],
  );
  expectPlainLinks(await screen.findByRole("dialog", { name: "Bracket" }), [
    "/files/cad-a",
    "/files/drawing-a",
  ]);
});

const pendingJob: VendorJob = {
  ...job,
  view: "current",
  reserved: true,
  status: "Pending approval",
};

it("marks pending Current jobs and links to the job without production controls", () => {
  render(
    <MemoryRouter>
      <JobCard job={pendingJob} accountId="shop-a" />
    </MemoryRouter>,
  );
  expect(screen.getByRole("status")).toHaveTextContent("Pending approval");
  expect(screen.getByRole("link", { name: "View job" })).toHaveAttribute(
    "href",
    "/v/shop-a/jobs/SO-42",
  );
  expect(screen.queryByRole("button", { name: /Dibs|Show parts/ })).toBeNull();
});

it("opens a read-only current job after Dibs", async () => {
  const user = userEvent.setup();
  let released = false;
  const router = createMemoryRouter([
    {
      path: "/",
      element: <JobCard job={job} accountId="shop-a" />,
    },
    {
      path: "/v/shop-a/jobs/SO-42",
      loader: () => (released ? job : pendingJob),
      Component: function Detail() {
        const current = useLoaderData() as VendorJob;
        useReservationRefresh(true);
        return <JobCard detail job={current} accountId="shop-a" />;
      },
      action: async ({ request }) => {
        expect(request.method).toBe("POST");
        expect((await request.formData()).get("intent")).toBe("dibs");
        return redirect("/v/shop-a/jobs/SO-42", 303);
      },
    },
  ]);
  render(<RouterProvider router={router} />);
  await user.click(await screen.findByRole("button", { name: "Dibs" }));
  expect(await screen.findByText(/Pending approval/)).toBeVisible();
  expect(screen.getByRole("link", { name: /Download ZIP/ })).toBeVisible();
  expect(
    screen.queryByRole("button", {
      name: /Dibs|Upload documents|Start production/,
    }),
  ).toBeNull();
  expect(screen.queryByRole("list", { name: "Progress" })).toBeNull();
  released = true;
  fireEvent.focus(window);
  expect(await screen.findByRole("button", { name: "Dibs" })).toBeEnabled();
  expect(screen.queryByText(/Pending approval/)).toBeNull();
});

it("opens the print directly from its row and offers one ZIP for the job", async () => {
  const user = userEvent.setup();
  const fetchFile = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response("drawing", {
      headers: { "Content-Type": "application/pdf" },
    }),
  );
  try {
    renderCard();
    expect(screen.getByRole("button", { name: "Dibs" })).toBeEnabled();
    expect(screen.getByRole("link", { name: /Download ZIP/ })).toHaveAttribute(
      "href",
      "/v/shop-a/jobs/SO-42/packet",
    );
    await user.click(screen.getByRole("button", { name: /Show parts/ }));
    expect(screen.queryByRole("link", { name: /Download Drawing/ })).toBeNull();
    const drawing = screen.getByRole("button", {
      name: /View drawing 1 for Bracket/,
    });
    const model = screen
      .getAllByRole("button", { name: /View Bracket in 3D/ })
      .at(-1)!;
    expect(model.nextElementSibling).toBe(drawing);
    expect(drawing).not.toHaveTextContent(/drawing/i);
    expect(drawing.querySelector(".thumb-badge")).toBeNull();
    const image = drawing.querySelector("img")!;
    fireEvent.load(image);
    expect(
      drawing.querySelector(".thumb-badge .lucide-file-text"),
    ).toBeVisible();
    expect(model.querySelector(".thumb-badge")).toBeNull();
    expect(image).toHaveAttribute(
      "src",
      "/v/shop-a/jobs/SO-42/files/drawing-thumbnail-b",
    );
    fireEvent.error(image);
    expect(drawing.querySelector("img")).toBeNull();
    expect(drawing.querySelector(".lucide-file-text")).toBeVisible();
    await user.click(drawing);
    const viewer = within(await screen.findByRole("dialog"));
    expect(await viewer.findByRole("img", { name: "Drawing for Bracket" })).toBeVisible();
    expect(fetchFile).toHaveBeenCalledWith(
      "/v/shop-a/jobs/SO-42/files/drawing-b?view=1",
      expect.anything(),
    );
    await user.click(viewer.getByRole("button", { name: "3D model" }));
    expect(
      await viewer.findByText("/v/shop-a/jobs/SO-42/files/mesh-b"),
    ).toBeVisible();
  } finally {
    fetchFile.mockRestore();
  }
});

it("keeps the summary icon-free and clickable if a thumbnail fails", async () => {
  const user = userEvent.setup();
  renderCard();
  const model = screen.getByRole("button", { name: /View Bracket in 3D/ });
  fireEvent.error(model.querySelector("img")!);
  expect(model.querySelector("svg")).toBeNull();
  expect(model).toHaveTextContent("Part 2");
  await user.click(model);
  expect(await screen.findByRole("dialog", { name: "Bracket" })).toBeVisible();
});

it.each(["card", "row"])(
  "opens the selected part from the %s and follows part changes",
  async (source) => {
    const user = userEvent.setup();
    renderCard();
    if (source === "row")
      await user.click(screen.getByRole("button", { name: /Show parts/ }));
    const trigger = screen
      .getAllByRole("button", { name: /View Bracket in 3D/ })
      .at(-1)!;
    expect(trigger).not.toHaveAttribute("title");
    expect(trigger.querySelector(".thumb-badge")).toBeNull();
    const image = trigger.querySelector("img")!;
    fireEvent.load(image);
    if (source === "card") expect(trigger.querySelector("svg")).toBeNull();
    else
      expect(trigger.querySelector(".thumb-badge .lucide-box")).toBeVisible();
    expect(image).toHaveAttribute("src", "/v/shop-a/jobs/SO-42/files/thumb-b");
    await user.click(trigger);
    const viewer = within(
      await screen.findByRole("dialog", { name: "Bracket" }),
    );
    expect(
      await viewer.findByText("/v/shop-a/jobs/SO-42/files/mesh-b"),
    ).toBeVisible();
    for (const value of ["4", "6061", "Anodized", "±0.01"]) {
      expect(viewer.getByText(value)).toBeVisible();
    }
    expect(viewer.getByRole("link")).toHaveAttribute(
      "href",
      "/v/shop-a/jobs/SO-42/files/drawing-b",
    );
    await user.click(viewer.getByRole("button", { name: "Previous" }));
    expect(viewer.getByRole("img", { name: "Plate" })).toHaveAttribute(
      "src",
      "/v/shop-a/jobs/SO-42/files/thumb-a",
    );
    expect(viewer.getByText("Steel")).toBeVisible();
    expect(viewer.queryByRole("link")).toBeNull();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());
  },
);

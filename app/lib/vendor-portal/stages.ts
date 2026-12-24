export const evidenceFields = {
  setup: {
    label: "Setup photo",
    prompt: "Show the first chips, setup or first part.",
    photo: true,
  },
  completed: {
    label: "Completed parts",
    prompt: "Show all completed parts together.",
    photo: true,
  },
  coc: { label: "Certificate of conformance", prompt: "", photo: false },
  report: { label: "Inspection report", prompt: "", photo: false },
  final: { label: "Final part photo", prompt: "", photo: true },
} as const;
export type Evidence = keyof typeof evidenceFields;
export const stages: {
  label: string;
  next?: string;
  action?: string;
  required: Evidence[];
}[] = [
  {
    label: "Assigned",
    next: "In_Production",
    action: "Start production",
    required: ["setup"],
  },
  {
    label: "In production",
    next: "In_Inspection",
    action: "Start inspection",
    required: ["completed"],
  },
  {
    label: "In inspection",
    next: "Ready_for_shipping",
    action: "Generate packing slip",
    required: ["coc", "report", "final"],
  },
  {
    label: "Ready for shipping",
    next: "Shipped",
    action: "Mark shipped",
    required: [],
  },
  { label: "Shipped", required: [] },
];

export function stageFor(status: string) {
  switch (status) {
    case "Pending":
    case "Waiting_For_Shop_Selection":
      return stages[0];
    case "In_Production":
      return stages[1];
    case "In_Inspection":
      return stages[2];
    default:
      return undefined;
  }
}
export function complete(
  required: Evidence[],
  evidence: Partial<Record<Evidence, string[]>> = {},
) {
  return required.every((key) => !!evidence[key]?.length);
}

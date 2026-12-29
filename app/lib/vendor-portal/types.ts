/** Explicit browser contract. Storage locators and internal notes stay on the server. */
export type View = "board" | "current" | "past";
export type JobDetails = {
  shipTo?: import("~/lib/document-addresses").ShippingDestination | null;
  documents: {
    id: string;
    name: string;
    isPO: boolean;
    previewable: boolean;
    tags?: string[];
  }[];
  tracking: { carrier: string | null; name: string | null; number: string }[];
};
export type MeshFormat = "glb" | "gltf" | "obj" | "stl";
export type VendorJobPart = {
  name: string;
  quantity: number;
  material: string | null;
  finishing: string | null;
  tolerance: string | null;
  thumbnailId: string | null;
  mesh: { id: string; format: MeshFormat } | null;
  files: (
    | { id: string; kind: "drawing"; thumbnailId?: string }
    | { id: string; kind: "cad" }
  )[];
};
export type VendorJob = {
  evidence?: Partial<Record<import("./stages").Evidence, string[]>>;
  packingSlipId?: string;
  orderNumber: string;
  view: View;
  status: string;
  reserved?: boolean;
  vendorPay: string | null;
  dueDate: string | null;
  deadline?: string;
  leadTime: number | null;
  nda: boolean;
  quantity: number;
  parts: VendorJobPart[];
  feedback?: import("./feedback").BoardFeedback | null;
};

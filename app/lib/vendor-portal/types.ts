/** Explicit browser contract. Storage locators and internal notes stay on the server. */
export type View = "board" | "current" | "past";
export type MeshFormat = "glb" | "gltf" | "obj" | "stl";
export type VendorJobPart = {
  name: string;
  quantity: number;
  material: string | null;
  finishing: string | null;
  tolerance: string | null;
  thumbnailId: string | null;
  mesh: { id: string; format: MeshFormat } | null;
  files: { id: string; kind: "drawing" | "cad" }[];
};
export type VendorJob = {
  orderNumber: string;
  view: View;
  status: string;
  vendorPay: string | null;
  dueDate: string | null;
  leadTime: number | null;
  nda: boolean;
  quantity: number;
  parts: VendorJobPart[];
};

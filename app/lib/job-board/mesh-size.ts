export type MeshSizeMm = { x: number; y: number; z: number };

export function formatMeshBoundingBoxInches(size: MeshSizeMm): string {
  const toIn = (mm: number) => (mm / 25.4).toFixed(2);
  return `${toIn(size.x)}" × ${toIn(size.y)}" × ${toIn(size.z)}"`;
}

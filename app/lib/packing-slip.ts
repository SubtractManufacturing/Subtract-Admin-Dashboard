/** Service charges and unlinked order lines do not represent physical parts. */
export function isPackingSlipLine(partId: string | null, name: string | null) {
  return partId != null && name?.trim().toLowerCase() !== "additional services";
}

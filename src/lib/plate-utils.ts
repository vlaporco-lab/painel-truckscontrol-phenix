/**
 * Normalizes a Brazilian vehicle plate (Mercosul or legacy),
 * always applying the Phenix KMM rule: in composite plates ("PLACA1 + PLACA2"),
 * take the FIRST plate.
 */
export function normalizeSinglePlate(raw: string): string {
  const firstSegment = raw.split("+")[0] ?? raw;
  return firstSegment.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function isValidPlate(plate: string): boolean {
  return /^[A-Z0-9]{4,10}$/.test(plate);
}

/**
 * Parses a pasted list of plates separated by newlines, semicolons, commas, or tabs.
 * Handles composite plates ("ABC1D23 + XYZ9K88") by always extracting the first plate.
 */
export function parsePastedPlates(rawInput: string): string[] {
  const tokens = rawInput
    .split(/[\r\n,;|\t]+/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  const unique = new Set<string>();
  for (const token of tokens) {
    // Handle "PLACA1 + PLACA2" before splitting on spaces
    const beforePlus = token.split("+")[0] ?? token;
    // Also tolerate space-separated list if no '+' was present
    const subParts = token.includes("+") ? [beforePlus] : beforePlus.split(/\s+/);
    for (const part of subParts) {
      const normalized = normalizeSinglePlate(part);
      if (isValidPlate(normalized)) {
        unique.add(normalized);
      }
    }
  }
  return Array.from(unique);
}

/**
 * LGPD masking for driver names: "CARLOS EDUARDO SILVA" -> "C*** E*** S***".
 * Preserves already-masked strings like "A*** V*** P***".
 */
export function maskDriverName(raw: string | null | undefined): string {
  if (!raw || !raw.trim()) return "Não identificado";
  const cleaned = raw.trim().replace(/\s+/g, " ");
  return cleaned
    .split(" ")
    .map((word) => {
      if (word.includes("***")) return word;
      const first = word.charAt(0).toUpperCase();
      return first ? `${first}***` : "";
    })
    .filter(Boolean)
    .join(" ");
}

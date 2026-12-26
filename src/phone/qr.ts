import { spawnSync } from "node:child_process";

// macOS can make QR codes, so lata needs no library for them.
const SCRIPT = `
ObjC.import("AppKit");
ObjC.import("CoreImage");
function run() {
  const input = $.NSFileHandle.fileHandleWithStandardInput.readDataToEndOfFile;
  const filter = $.CIFilter.filterWithName("CIQRCodeGenerator");
  filter.setDefaults;
  filter.setValueForKey(input, "inputMessage");
  filter.setValueForKey($("M"), "inputCorrectionLevel");
  const image = $.NSBitmapImageRep.alloc.initWithCIImage(filter.outputImage);
  const rows = [];
  for (let y = 0; y < Number(image.pixelsHigh); y++) {
    let row = "";
    for (let x = 0; x < Number(image.pixelsWide); x++) {
      row += image.colorAtXY(x, y).redComponent < 0.5 ? "1" : "0";
    }
    rows.push(row);
  }
  return rows.join(" ");
}`;

/** Scanners need an empty edge. macOS leaves only one square. */
const EDGE = 3;

/** Rows of squares, true for black. Null if macOS couldn't make one. */
export function qrSquares(text: string): boolean[][] | null {
  // Through stdin, because other programs can see a command's arguments.
  const { status, stdout } = spawnSync(
    "/usr/bin/osascript",
    ["-l", "JavaScript", "-e", SCRIPT],
    { input: text, encoding: "utf8", timeout: 15_000 },
  );
  const rows = (stdout ?? "").trim().split(" ");
  const isSquare = rows.every(
    (row) => /^[01]+$/.test(row) && row.length === rows.length,
  );
  if (status !== 0 || !isSquare) return null;
  return rows.map((row) => [...row].map((square) => square === "1"));
}

/** For a terminal. Sets both colors, or a dark theme would invert the code. */
export function drawQr(squares: boolean[][]): string {
  const size = squares.length + 2 * EDGE;
  const isBlack = (x: number, y: number) =>
    squares[y - EDGE]?.[x - EDGE] ?? false;
  const lines: string[] = [];
  // Each character is two squares, one above the other.
  for (let y = 0; y < size; y += 2) {
    let line = "";
    for (let x = 0; x < size; x++) {
      const top = isBlack(x, y) ? "30" : "97";
      const bottom = isBlack(x, y + 1) ? "40" : "107";
      line += `\x1b[${top};${bottom}m▀`;
    }
    lines.push(`${line}\x1b[0m`);
  }
  return lines.join("\n");
}

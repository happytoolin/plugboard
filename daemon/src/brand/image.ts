/** A picture's size from its first bytes, without decoding it: enough to tell a logo from a 16-pixel favicon or a wordmark. */
export interface Measure {
	width: number;
	height: number;
	/** Drawn from shapes, so sharp at any size. */
	vector: boolean;
}

export function measure(data: Uint8Array): Measure | undefined {
	const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
	const ascii = (at: number, length: number) => String.fromCharCode(...data.subarray(at, at + length));
	const sized = (width: number, height: number): Measure | undefined => (width > 0 && height > 0 ? { width, height, vector: false } : undefined);
	try {
		if (view.getUint32(0) === 0x89504e47) return sized(view.getUint32(16), view.getUint32(20));
		if (ascii(0, 3) === "GIF") return sized(view.getUint16(6, true), view.getUint16(8, true));
		if (view.getUint16(0) === 0xffd8) return jpeg(view, sized);
		if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
			const kind = ascii(12, 4);
			if (kind === "VP8X") return sized(1 + (view.getUint32(24, true) & 0xffffff), 1 + (view.getUint32(26, true) >>> 8));
			if (kind === "VP8L") return sized(1 + (view.getUint32(21, true) & 0x3fff), 1 + ((view.getUint32(21, true) >>> 14) & 0x3fff));
			return sized(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
		}
		// .ico: the largest of its pictures. A width of 0 means 256.
		if (view.getUint32(0) === 0x00000100) {
			const sizes = Array.from({ length: Math.min(view.getUint16(4, true), 32) }, (_, i) => [data[6 + i * 16] || 256, data[7 + i * 16] || 256] as const);
			const [width, height] = sizes.sort((a, b) => b[0] - a[0])[0] ?? [0, 0];
			return sized(width, height);
		}
	} catch {
		// Cut short, or not what its first bytes say.
		return undefined;
	}
	return svg(new TextDecoder().decode(data.subarray(0, 4_000)));
}

function jpeg(view: DataView, sized: (width: number, height: number) => Measure | undefined): Measure | undefined {
	for (let at = 2; at + 9 < view.byteLength; ) {
		if (view.getUint8(at) !== 0xff) return undefined;
		const marker = view.getUint8(at + 1);
		// A start-of-frame marker holds the size; 0xc4, 0xc8, and 0xcc are other things in the same range.
		if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) return sized(view.getUint16(at + 7), view.getUint16(at + 5));
		at += 2 + view.getUint16(at + 2);
	}
	return undefined;
}

function svg(text: string): Measure | undefined {
	const tag = /<svg\b[^>]*>/i.exec(text)?.[0];
	if (!tag) return undefined;
	const box = /viewBox\s*=\s*["']\s*[-\d.]+[\s,]+[-\d.]+[\s,]+([\d.]+)[\s,]+([\d.]+)/i.exec(tag);
	const side = (name: string) => Number(new RegExp(`\\b${name}\\s*=\\s*["']([\\d.]+)(?:px)?["']`, "i").exec(tag)?.[1] ?? 0);
	const width = Number(box?.[1] ?? side("width")) || 1;
	const height = Number(box?.[2] ?? side("height")) || width;
	return { width, height, vector: true };
}

/** Square enough for an icon tile: a wordmark would be squeezed or tiny. */
export const isSquare = ({ width, height }: Measure): boolean => Math.max(width, height) / Math.min(width, height) <= 1.25;

/**
 * Whether the app can show it as a logo. Not a letter on a tinted square (what the logo service answers with when
 * it has no logo: the app draws its own), and not an SVG made of what macOS doesn't draw: a picture or HTML inside.
 */
export function isDrawable(data: Uint8Array): boolean {
	if (!measure(data)?.vector) return data.length > 0;
	const text = new TextDecoder().decode(data);
	if (/<(?:image|foreignObject)\b/i.test(text)) return false;
	return /<(?:path|circle|polygon|ellipse|polyline|use|line)\b/i.test(text) || !/<text\b/i.test(text);
}

import { chmod, mkdir, realpath, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

/**
 * Write another app's config file in one step: a new file next to it, renamed over it. An app that watches its file
 * never reads half of one (T3 Code falls back to its default settings when it can't read its own). The file keeps
 * its permissions, and a link (dotfiles kept elsewhere) stays a link.
 */
export async function writeClientFile(file: string, text: string): Promise<void> {
	const target = await realpath(file).catch(() => file);
	await mkdir(dirname(target), { recursive: true });
	const mode = (await stat(target).catch(() => undefined))?.mode;
	const staging = join(dirname(target), `.${basename(target)}.${process.pid}.plug`);
	try {
		await Bun.write(staging, text);
		if (mode !== undefined) await chmod(staging, mode & 0o777);
		await rename(staging, target);
	} catch (error) {
		await rm(staging, { force: true });
		throw error;
	}
}

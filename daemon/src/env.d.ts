declare module "*.wasm" {
	/** Path to the file: on disk from source, under /$bunfs/ in the compiled binary. */
	const path: string;
	export default path;
}

/// <reference types="vite/client" />

declare module "*.md?raw" {
	const content: string;
	export default content;
}

declare module "*.js?raw" {
	const content: string;
	export default content;
}

/** The module and what it imports, bundled into the text of one classic script (`scripts/page-script.ts`). */
declare module "*.ts?script" {
	const script: string;
	export default script;
}

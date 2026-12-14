import { afterEach, describe, expect, it, vi } from "vitest";
import { createCmsClient, UncertainCmsWriteError } from "../src/worker/builder/cms/client.js";

const contentGet = { name: "content_get", serverId: "emdash", inputSchema: {} };
const contentCreate = {
	name: "content_create",
	serverId: "emdash",
	inputSchema: { properties: { data: { type: "object" } } },
};
const contentPublish = { name: "content_publish", serverId: "emdash", inputSchema: {} };
const tools = [contentGet, contentCreate, contentPublish];
const response = { content: [{ type: "text", text: '{"item":{"id":"loaf"}}' }] };
const log = () => {};

describe("CMS transport", () => {
	afterEach(() => vi.useRealTimers());

	it("retries a lost read and a temporary server error", async () => {
		vi.useFakeTimers();
		const callTool = vi
			.fn()
			.mockRejectedValueOnce(new Error("connection lost"))
			.mockResolvedValueOnce({ isError: true, content: [{ type: "text", text: "503" }] })
			.mockResolvedValue(response);
		const waitForDevServer = vi.fn(async () => {});
		const cms = createCmsClient({ listTools: () => tools, callTool, waitForDevServer, log });
		const read = cms.call(contentGet, { id: "loaf" });
		await vi.advanceTimersByTimeAsync(2_000);
		await expect(read).resolves.toEqual({ status: "ok", result: response });
		expect(waitForDevServer).toHaveBeenCalledTimes(2);
		expect(callTool).toHaveBeenCalledTimes(3);
	});

	it.each(["connection lost", "abort after dispatch"])(
		"pauses further writes when a dispatched write loses its response (%s)",
		async (reason) => {
			const signal = new AbortController();
			const error = new Error(reason);
			const sent: Array<{ name: string; args: Record<string, unknown> }> = [];
			const onUncertainWrite = vi.fn();
			const onReconciledWrite = vi.fn();
			const waitForDevServer = vi.fn(async () => {});
			const cms = createCmsClient({
				listTools: () => tools,
				async callTool(request, _signal, markDispatched) {
					markDispatched();
					sent.push({ name: request.name, args: request.arguments });
					if (request.name === contentCreate.name) {
						if (reason === "abort after dispatch") signal.abort(error);
						throw error;
					}
					return response;
				},
				waitForDevServer,
				log,
				onUncertainWrite,
				onReconciledWrite,
			});

			const uncertain = await cms
				.call(contentCreate, { data: '{"title":"Rye"}' }, signal.signal)
				.catch((failure: unknown) => failure);
			expect(uncertain).toBeInstanceOf(UncertainCmsWriteError);
			expect(onUncertainWrite).toHaveBeenCalledExactlyOnceWith("content_create");
			await expect(cms.call(contentPublish, { id: "loaf" })).rejects.toThrow("writes are paused");
			await expect(cms.call(contentGet, { id: "loaf" })).resolves.toEqual({
				status: "ok",
				result: response,
			});
			cms.confirmWrite(new UncertainCmsWriteError("content_create", error));
			await expect(cms.call(contentPublish, { id: "loaf" })).rejects.toThrow("writes are paused");
			expect(onReconciledWrite).not.toHaveBeenCalled();
			expect(waitForDevServer).not.toHaveBeenCalled();
			expect(sent).toEqual([
				{ name: "content_create", args: { data: { title: "Rye" } } },
				{ name: "content_get", args: { id: "loaf" } },
			]);
		},
	);

	it("keeps writes available after a failure before dispatch", async () => {
		const onUncertainWrite = vi.fn();
		const callTool = vi
			.fn()
			.mockRejectedValueOnce(new Error("Could not prepare CMS request"))
			.mockResolvedValue(response);
		const cms = createCmsClient({
			listTools: () => tools,
			callTool,
			waitForDevServer: async () => {},
			log,
			onUncertainWrite,
		});
		await expect(cms.call(contentCreate, {})).rejects.toThrow("Could not prepare CMS request");
		await expect(cms.call(contentCreate, {})).resolves.toEqual({ status: "ok", result: response });
		expect(callTool).toHaveBeenCalledTimes(2);
		expect(onUncertainWrite).not.toHaveBeenCalled();
	});
});

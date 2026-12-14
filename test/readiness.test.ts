import { describe, expect, it } from "vitest";
import {
	recordBuilderMilestone,
	recordPersonalizationMilestone,
	summarizeInitialBuildBenchmark,
	type BuilderReadinessState,
} from "../src/worker/readiness.js";

describe("builder readiness", () => {
	it("records granular flags and elapsed time from container start", () => {
		const started = recordBuilderMilestone({}, "containerStarting", 1_000);
		expect(started).toEqual({
			state: { milestones: { containerStarting: 1_000 } },
			elapsedMs: 0,
		});

		const preview = recordBuilderMilestone(started!.state, "previewReady", 1_450);
		expect(preview).toEqual({
			state: {
				previewReady: true,
				milestones: { containerStarting: 1_000, previewReady: 1_450 },
			},
			elapsedMs: 450,
		});
	});

	it("does not overwrite the first observation of a milestone", () => {
		const state = {
			previewReady: true,
			milestones: { containerStarting: 1_000, previewReady: 1_500 },
		};
		expect(recordBuilderMilestone(state, "previewReady", 9_000)).toBeUndefined();
	});

	it("tracks CMS, tool, personalization, and completion independently", () => {
		let state = recordBuilderMilestone({}, "containerStarting", 1_000)!.state;
		for (const [milestone, at] of [
			["cmsReady", 2_000],
			["agentToolsReady", 2_500],
			["personalized", 3_000],
			["complete", 4_000],
		] as const) {
			state = recordBuilderMilestone(state, milestone, at)!.state;
		}

		expect(state).toMatchObject({
			cmsReady: true,
			agentToolsReady: true,
			personalized: true,
			complete: true,
		});
	});

	it("tracks build eligibility and model start independently", () => {
		let state: BuilderReadinessState = recordBuilderMilestone(
			{},
			"containerStarting",
			1_000,
		)!.state;
		state = recordBuilderMilestone(state, "buildEligible", 2_000)!.state;
		state = recordBuilderMilestone(state, "buildStarting", 2_250)!.state;

		expect(state.milestones).toMatchObject({
			buildEligible: 2_000,
			buildStarting: 2_250,
		});
		expect(state.complete).toBeUndefined();
	});

	it("records personalization only after a successful initial preview refresh", () => {
		const state = { milestones: { buildStarting: 1_000 } };
		expect(recordPersonalizationMilestone(state, true, false, 1_500)).toBeUndefined();
		expect(recordPersonalizationMilestone(state, false, true, 1_500)).toBeUndefined();
		expect(recordPersonalizationMilestone(state, true, true, 1_500)?.state).toEqual({
			personalized: true,
			milestones: { buildStarting: 1_000, personalized: 1_500 },
		});
	});

	it("summarizes only quality-valid completed build steps", () => {
		const summary = summarizeInitialBuildBenchmark(
			{
				buildEligible: 1_000,
				buildStarting: 1_250,
				personalized: 2_000,
				complete: 2_500,
			},
			[
				{
					toolCalls: [{ toolName: "write_file" }],
					toolResults: [],
				},
				{
					toolCalls: [{ toolName: "validate_site" }],
					toolResults: [{ toolName: "validate_site", output: { success: true } }],
				},
				{
					toolCalls: [{ toolName: "view_preview" }],
					toolResults: [{ toolName: "view_preview", output: { success: true } }],
				},
			],
		);

		expect(summary).toEqual({
			qualityValid: true,
			rejectionReasons: [],
			stepCount: 3,
			toolCalls: { validate_site: 1, view_preview: 1, write_file: 1 },
			questionnaireToPersonalizedMs: 1_000,
			modelToPersonalizedMs: 750,
			modelToFinishMs: 1_250,
		});
	});

	it("accepts the final preview a passing validation delivers", () => {
		const summary = summarizeInitialBuildBenchmark(
			{ buildEligible: 1_000, buildStarting: 1_250, personalized: 2_000, complete: 2_500 },
			[
				{ toolCalls: [{ toolName: "write_file" }], toolResults: [] },
				{
					toolCalls: [{ toolName: "validate_site" }],
					toolResults: [
						{
							toolName: "validate_site",
							output: {
								success: true,
								preview: { shotId: "00000000-0000-4000-8000-000000000003", revision: 1 },
							},
						},
					],
				},
				{ toolCalls: [], toolResults: [] },
			],
		);

		expect(summary).toMatchObject({
			qualityValid: true,
			rejectionReasons: [],
			modelToFinishMs: 1_250,
		});
		// A passing validation without a capture still needs view_preview afterwards.
		expect(
			summarizeInitialBuildBenchmark({}, [
				{
					toolCalls: [{ toolName: "validate_site" }],
					toolResults: [{ toolName: "validate_site", output: { success: true } }],
				},
			]).rejectionReasons,
		).toEqual(["missing-final-preview"]);
	});

	it("rejects a build without final preview evidence or with a later mutation", () => {
		const missingPreview = summarizeInitialBuildBenchmark({}, [
			{
				toolCalls: [{ toolName: "validate_site" }],
				toolResults: [{ toolName: "validate_site", output: { success: true } }],
			},
		]);
		expect(missingPreview.qualityValid).toBe(false);
		expect(missingPreview.rejectionReasons).toContain("missing-final-preview");

		const laterMutation = summarizeInitialBuildBenchmark({}, [
			{
				toolCalls: [{ toolName: "validate_site" }],
				toolResults: [{ toolName: "validate_site", output: { success: true } }],
			},
			{
				toolCalls: [{ toolName: "write_files" }],
				toolResults: [{ toolName: "write_files", output: { success: true } }],
			},
			{
				toolCalls: [{ toolName: "view_preview" }],
				toolResults: [{ toolName: "view_preview", output: { success: true } }],
			},
		]);
		expect(laterMutation.qualityValid).toBe(false);
		expect(laterMutation.rejectionReasons).toContain("mutation-after-validation");
	});

	it("does not treat restart or deploy operations as site mutations", () => {
		for (const toolName of ["restart_dev_server", "deploy_site"]) {
			const summary = summarizeInitialBuildBenchmark({}, [
				{
					toolCalls: [{ toolName: "validate_site" }],
					toolResults: [{ toolName: "validate_site", output: { success: true } }],
				},
				{
					toolCalls: [{ toolName }],
					toolResults: [{ toolName, output: { success: true } }],
				},
				{
					toolCalls: [{ toolName: "view_preview" }],
					toolResults: [{ toolName: "view_preview", output: { success: true } }],
				},
			]);

			expect(summary.qualityValid, toolName).toBe(true);
		}
	});

	it("does not reject explicit no-op or cached mutations after validation", () => {
		for (const output of [
			{ success: true, changed: false },
			{ success: true, cached: true, changed: false },
		]) {
			const summary = summarizeInitialBuildBenchmark({}, [
				{
					toolCalls: [{ toolName: "validate_site" }],
					toolResults: [{ toolName: "validate_site", output: { success: true } }],
				},
				{
					toolCalls: [{ toolName: "write_file" }],
					toolResults: [{ toolName: "write_file", output }],
				},
				{
					toolCalls: [{ toolName: "view_preview" }],
					toolResults: [{ toolName: "view_preview", output: { success: true } }],
				},
			]);

			expect(summary.qualityValid).toBe(true);
		}
	});

	it("tracks block schema evolution as a mutation unless it is a no-op", () => {
		for (const toolName of [
			"update_blocks_field",
			"schema_update_block_type",
			"schema_activate_block_type_version",
		]) {
			const summarize = (changed: boolean) =>
				summarizeInitialBuildBenchmark({}, [
					{
						toolCalls: [{ toolName: "validate_site" }],
						toolResults: [{ toolName: "validate_site", output: { success: true } }],
					},
					{
						toolCalls: [{ toolName }],
						toolResults: [{ toolName, output: { success: true, changed } }],
					},
					{
						toolCalls: [{ toolName: "view_preview" }],
						toolResults: [{ toolName: "view_preview", output: { success: true } }],
					},
				]);

			expect(summarize(true).qualityValid, toolName).toBe(false);
			expect(summarize(false).qualityValid, toolName).toBe(true);
		}
	});
});

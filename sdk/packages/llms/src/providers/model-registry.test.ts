import { afterEach, describe, expect, it } from "vitest";
import {
	getMergedModelsForProviderSync,
	getModelOverridesForProvider,
	getModelsForProvider,
	MODEL_COLLECTIONS_BY_PROVIDER_ID,
	registerModel,
	registerProvider,
	resetRegistry,
} from "./model-registry";

const PROVIDER_ID = "model-filter-test";

afterEach(() => {
	resetRegistry();
});

describe("getModelsForProvider", () => {
	it("filters the merged provider catalog through query options", async () => {
		registerProvider({
			provider: {
				id: PROVIDER_ID,
				name: "Model Filter Test",
				defaultModelId: "legacy",
				client: "custom",
				source: "system",
			},
			models: {
				legacy: { id: "legacy", name: "Legacy" },
				chat: {
					id: "chat",
					name: "Chat",
					operation: "language",
					modalities: { input: ["text"], output: ["text"] },
				},
				mixed: {
					id: "mixed",
					name: "Mixed",
					operation: "language",
					modalities: {
						input: ["text", "image"],
						output: ["text", "image"],
					},
				},
				image: {
					id: "image",
					name: "Image",
					operation: "image-generation",
					modalities: { input: ["text"], output: ["image"] },
				},
				transcription: {
					id: "transcription",
					name: "Transcription",
					operation: "transcription",
					modalities: { input: ["audio"], output: ["text"] },
				},
			},
		});
		registerModel(PROVIDER_ID, "speech", {
			id: "speech",
			name: "Speech",
			operation: "speech-generation",
			modalities: { input: ["text"], output: ["audio"] },
		});

		expect(Object.keys(await getModelsForProvider(PROVIDER_ID))).toEqual([
			"legacy",
			"chat",
			"mixed",
			"image",
			"transcription",
			"speech",
		]);
		expect(
			Object.keys(await getModelsForProvider(PROVIDER_ID, { filter: "chat" })),
		).toEqual(["legacy", "chat", "mixed"]);
	});

	it("exposes runtime model overrides without the bundled provider models", async () => {
		registerModel("anthropic", "custom-claude", {
			id: "custom-claude",
			name: "Custom Claude",
		});

		await expect(getModelOverridesForProvider("anthropic")).resolves.toEqual({
			"custom-claude": {
				id: "custom-claude",
				name: "Custom Claude",
			},
		});
	});
});

describe("getMergedModelsForProviderSync", () => {
	it("surfaces runtime-registered models for a built-in provider", () => {
		registerModel("openai-compatible", "flashnext", {
			id: "flashnext",
			name: "flashnext",
			contextWindow: 200000,
		});

		// The raw collection intentionally omits runtime overrides, so it is not
		// a safe source for effective model metadata.
		expect(
			MODEL_COLLECTIONS_BY_PROVIDER_ID["openai-compatible"]?.models["flashnext"],
		).toBeUndefined();
		expect(
			getMergedModelsForProviderSync("openai-compatible")?.["flashnext"],
		).toMatchObject({ id: "flashnext", contextWindow: 200000 });
	});

	it("keeps bundled models and lets runtime overrides win", () => {
		registerModel("openai-compatible", "gpt-4o", {
			id: "gpt-4o",
			name: "GPT-4o (custom)",
			contextWindow: 32000,
		});

		expect(getMergedModelsForProviderSync("openai-compatible")?.["gpt-4o"]).toMatchObject(
			{ name: "GPT-4o (custom)", contextWindow: 32000 },
		);
	});

	it("returns undefined for an unknown provider", () => {
		expect(getMergedModelsForProviderSync("unknown-provider")).toBeUndefined();
	});
});

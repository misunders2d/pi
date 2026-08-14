import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadProjectContextFiles } from "../../../src/core/resource-loader.ts";

describe("regression #8116: context files deduplicate by canonical path", () => {
	let root: string;
	let agentDir: string;
	let cwd: string;

	beforeEach(() => {
		root = join(tmpdir(), `pi-context-dedup-${Date.now()}-${Math.random().toString(36).slice(2)}`);
		agentDir = join(root, "agent");
		cwd = join(root, "project");
		mkdirSync(agentDir, { recursive: true });
		mkdirSync(cwd, { recursive: true });
	});

	afterEach(() => {
		if (root && existsSync(root)) rmSync(root, { recursive: true, force: true });
	});

	it("loads the same global and ancestor path once", () => {
		writeFileSync(join(agentDir, "AGENTS.md"), "shared instructions");

		const files = loadProjectContextFiles({ cwd: agentDir, agentDir });

		expect(files).toEqual([{ path: join(agentDir, "AGENTS.md"), content: "shared instructions" }]);
	});

	it.skipIf(process.platform === "win32")("loads symlink aliases once while retaining the first display path", () => {
		const globalPath = join(agentDir, "AGENTS.md");
		writeFileSync(globalPath, "shared instructions");
		symlinkSync(globalPath, join(cwd, "AGENTS.md"), "file");

		const files = loadProjectContextFiles({ cwd, agentDir });

		expect(files).toEqual([{ path: globalPath, content: "shared instructions" }]);
	});

	it("preserves distinct layered files with identical content", () => {
		writeFileSync(join(agentDir, "AGENTS.md"), "same instructions");
		writeFileSync(join(cwd, "AGENTS.md"), "same instructions");

		const files = loadProjectContextFiles({ cwd, agentDir });

		expect(files).toEqual([
			{ path: join(agentDir, "AGENTS.md"), content: "same instructions" },
			{ path: join(cwd, "AGENTS.md"), content: "same instructions" },
		]);
	});
});

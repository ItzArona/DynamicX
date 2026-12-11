import { formatEditionLabel, resolveProjectEdition } from "./types";
import type { ProjectSummary } from "./types";

export function compactCount(count: number): string {
  if (!Number.isFinite(count) || count < 0) return "0";
  const units = ["", "K", "M", "B", "T"];
  let unit = 0,
    n = Math.floor(count);
  while (n >= 1000 && unit < units.length - 1) {
    n /= 1000;
    unit++;
  }
  n = Math.round(n * 10) / 10;
  if (n >= 1000 && unit < units.length - 1) {
    n = 1;
    unit++;
  }
  return String(n) + units[unit];
}

export function ProjectBadges({
  project,
}: {
  project: Pick<
    ProjectSummary,
    "constructionStatus" | "blockCount" | "edition" | "loader" | "version"
  >;
}) {
  const status = project.constructionStatus || "INACTIVE";
  const edition = resolveProjectEdition(project);
  const editionLabel = formatEditionLabel(project);
  const editionTitle =
    edition === "java"
      ? `Minecraft Java 版（${editionLabel}${
          project.version ? " · " + project.version : ""
        }）`
      : `Minecraft Bedrock 版${
          project.version ? "（" + project.version + "）" : ""
        }`;
  return (
    <span className="project-badges">
      <span
        className="edition-badge"
        data-edition={edition}
        title={editionTitle}
        aria-label={editionTitle}
      >
        {editionLabel}
      </span>
      <span
        className="construction-badge"
        data-state={status}
        title="施工状态：MCP 会话活跃，15 秒无请求后空闲；断开后不活跃"
        aria-label={"施工状态 " + status}
      >
        <i />
        {status}
      </span>
      <span
        className="block-count-badge"
        title={project.blockCount.toLocaleString() + " 个方块"}
        aria-label={project.blockCount + " 个方块"}
      >
        <svg
          width="12"
          height="12"
          viewBox="0 0 16 16"
          fill="none"
          stroke="currentColor"
          aria-hidden="true"
        >
          <path d="m8 1 6 3v8l-6 3-6-3V4l6-3Zm0 6 6-3M8 7 2 4m6 3v8" />
        </svg>
        {compactCount(project.blockCount)}
      </span>
    </span>
  );
}

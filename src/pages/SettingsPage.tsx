import { useEffect, useState } from "react";
import { useInRouterContext, useSearchParams } from "react-router-dom";
import { Check } from "lucide-react";
import { PageHeader } from "@/components/patterns/PageHeader";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { Radio } from "@/components/ui/radio";
import { Button } from "@/components/ui/button";
import { usePreferences } from "@/features/preferences/PreferencesProvider";
import { GitHubAccountPanel } from "@/features/workspace-connection/components/GitHubAccountPanel";
import { RealtimeHubSettingsPanel } from "@/features/realtime/RealtimeHubSettingsPanel";
import type { DisplayDensity } from "@/features/preferences/display-density";
import { cn } from "@/lib/utils";
import { BuildInfoPanel } from "@/features/build-info/BuildInfoPanel";
import type { BuildInfoGateway } from "@/features/build-info/BuildInfoGateway";
import { createBuildInfoGateway } from "@/infrastructure/build-info/createBuildInfoGateway";
import { AiSettingsPanel } from "@/features/ai/AiSettingsPanel";
import type { AiGateway } from "@/features/ai/AiGateway";
import { CodeRepositoriesPanel } from "@/features/code-repositories/CodeRepositoriesPanel";
import type { CodeRepositoriesGateway } from "@/features/code-repositories/CodeRepositoriesGateway";
import { WorkspaceManagementPage } from "@/features/workspace-management/WorkspaceManagementPage";
import type { WorkspaceManagementGateway } from "@/features/workspace-management/WorkspaceManagementGateway";
import { TauriWorkspaceManagementGateway } from "@/infrastructure/workspace-management/TauriWorkspaceManagementGateway";
import { useOptionalActiveProject } from "@/features/active-project/ActiveProjectProvider";
import { NavigationGuardProvider, useNavigationGuard, useOptionalNavigationGuard } from "@/features/navigation/NavigationGuard";
import { PwaInstallCard } from "@/features/pwa/PwaInstallCard";
import { usePwaRuntime } from "@/features/pwa/PwaRuntimeContext";

const settingsCategories = [
  "Workspaces",
  "외부 연결",
  "작업 방식",
  "화면",
  "AI 연동",
  "앱 정보",
];

const webPwaSettingsCategories = [
  "외부 연결",
  "화면",
  "앱 정보",
];

/** `#/settings?category=...` 딥링크를 초기 카테고리로 매핑한다. 없으면 기존 기본 "화면". */
function resolveSettingsCategory(value: string | null, fallback = "화면"): string {
  if (!value) {
    return fallback;
  }
  const key = value.trim().toLowerCase();
  if (key === "workspaces") return "Workspaces";
  if (
    key === "external" ||
    key === "external-connection" ||
    key === "외부 연결" ||
    key === "외부연결"
  ) {
    return "외부 연결";
  }
  if (
    key === "workflow" ||
    key === "document" ||
    key === "documents" ||
    key === "문서" ||
    key === "작업 방식" ||
    key === "작업방식"
  ) {
    return "작업 방식";
  }
  if (key === "display" || key === "screen" || key === "화면") {
    return "화면";
  }
  if (key === "ai" || key === "ai 연동" || key === "ai연동") {
    return "AI 연동";
  }
  if (
    key === "app-info" ||
    key === "appinfo" ||
    key === "앱 정보" ||
    key === "앱정보"
  ) {
    return "앱 정보";
  }
  return fallback;
}

function categoryToParam(category: string): string {
  switch (category) {
    case "Workspaces":
      return "workspaces";
    case "외부 연결":
      return "external";
    case "작업 방식":
      return "workflow";
    case "AI 연동":
      return "ai";
    case "앱 정보":
      return "app-info";
    case "화면":
    default:
      return "display";
  }
}

/**
 * HashRouter(`#/settings?category=...`) query를 읽는다.
 * Router 밖(단위 테스트)에서도 기본값으로 동작하도록 hook 없이 hash를 직접 파싱한다.
 */
function readInitialSettingsCategory(fallback = "화면"): string {
  try {
    const hash = window.location.hash;
    const queryIndex = hash.indexOf("?");
    if (queryIndex === -1) {
      return fallback;
    }
    const params = new URLSearchParams(hash.slice(queryIndex + 1));
    return resolveSettingsCategory(params.get("category"), fallback);
  } catch {
    return fallback;
  }
}

const options: Array<{
  value: DisplayDensity;
  label: string;
  description: string;
}> = [
  {
    value: "default",
    label: "기본",
    description: "문서 읽기와 작업 화면의 균형 잡힌 기본 크기",
  },
  {
    value: "compact",
    label: "촘촘하게",
    description: "Board와 탐색에서 더 많은 정보를 표시",
  },
];

const defaultBuildInfoGateway = createBuildInfoGateway();
const defaultWorkspaceManagementGateway = new TauriWorkspaceManagementGateway();

interface SettingsPageProps {
  buildInfoGateway?: BuildInfoGateway;
  aiGateway?: AiGateway;
  codeRepositoriesGateway?: CodeRepositoriesGateway;
  workspaceManagementGateway?: WorkspaceManagementGateway;
}

export function SettingsPage(props: SettingsPageProps) {
  const guard = useOptionalNavigationGuard();
  return guard ? <SettingsPageContent {...props} /> : <NavigationGuardProvider><SettingsPageContent {...props} /></NavigationGuardProvider>;
}
function SettingsPageContent(props: SettingsPageProps) {
  const inRouterContext = useInRouterContext();
  return inRouterContext ? (
    <RouterSettingsPage {...props} />
  ) : (
    <StandaloneSettingsPage {...props} />
  );
}

function RouterSettingsPage(props: SettingsPageProps) {
  const { isWebPwa } = usePwaRuntime();
  const defaultCategory = isWebPwa ? "외부 연결" : "화면";
  const [searchParams, setSearchParams] = useSearchParams();
  const rawCategory = searchParams.get("category");
  const [activeCategory, setActiveCategory] = useState(() =>
    rawCategory !== null
      ? resolveSettingsCategory(rawCategory, defaultCategory)
      : readInitialSettingsCategory(defaultCategory),
  );

  useEffect(() => {
    if (rawCategory !== null) {
      setActiveCategory(resolveSettingsCategory(rawCategory, defaultCategory));
    }
  }, [defaultCategory, rawCategory]);

  const handleCategorySelect = (nextCategory: string) => {
    setActiveCategory(nextCategory);
    setSearchParams(
      (prev) => {
        const nextParams = new URLSearchParams(prev);
        nextParams.set("category", categoryToParam(nextCategory));
        return nextParams;
      },
      { replace: true },
    );
  };

  return (
    <SettingsPageView
      {...props}
      activeCategory={activeCategory}
      onSelectCategory={handleCategorySelect}
    />
  );
}

function StandaloneSettingsPage(props: SettingsPageProps) {
  const { isWebPwa } = usePwaRuntime();
  const defaultCategory = isWebPwa ? "외부 연결" : "화면";
  const [activeCategory, setActiveCategory] = useState(() =>
    readInitialSettingsCategory(defaultCategory),
  );
  return (
    <SettingsPageView
      {...props}
      activeCategory={activeCategory}
      onSelectCategory={setActiveCategory}
    />
  );
}

function SettingsPageView({
  buildInfoGateway = defaultBuildInfoGateway,
  aiGateway,
  codeRepositoriesGateway,
  workspaceManagementGateway = defaultWorkspaceManagementGateway,
  activeCategory,
  onSelectCategory,
}: SettingsPageProps & {
  activeCategory: string;
  onSelectCategory: (category: string) => void;
}) {
  const { isWebPwa } = usePwaRuntime();
  const { displayDensity, isLoading, setDisplayDensity } = usePreferences();
  const navigation = useNavigationGuard();
  const activeProject = useOptionalActiveProject();
  const visibleCategories = isWebPwa
    ? webPwaSettingsCategories
    : settingsCategories;

  return (
    <section
      className="min-h-full bg-[var(--color-surface)] px-[var(--page-padding-inline)] pt-[var(--page-block-start)] pb-[var(--space-10)]"
      aria-labelledby="settings-title"
    >
      <PageHeader
        titleId="settings-title"
        title="Settings"
      />
      <div className="mt-[var(--space-8)] grid max-w-[1120px] gap-[var(--space-8)] md:grid-cols-[180px_1fr]">
        <aside aria-labelledby="settings-categories-title">
          <h2 id="settings-categories-title" className="sr-only">
            설정 카테고리
          </h2>
          <ul className="m-0 grid list-none content-start gap-1 p-0">
            {visibleCategories.map((item) => (
              <li key={item}>
                <Button
                  type="button"
                  variant="ghost"
                  onClick={() => { if (item !== activeCategory) navigation.request(() => onSelectCategory(item)); }}
                  aria-current={item === activeCategory ? "page" : undefined}
                  className={cn(
                    "w-full justify-start",
                    item === activeCategory &&
                      "bg-[var(--color-primary-soft)] font-[number:var(--font-weight-control)] text-[var(--color-primary-text)]",
                  )}
                >
                  {item}
                </Button>
              </li>
            ))}
          </ul>
        </aside>
        {activeCategory === "Workspaces" ? (
          <WorkspaceManagementPage embedded gateway={workspaceManagementGateway} titleId="workspace-settings-title" onRegistrationChange={() => activeProject?.listLinkedProjects()} />
        ) : activeCategory === "외부 연결" ? (
          <div className="grid gap-[var(--space-8)]">
            <PwaInstallCard />
            <GitHubAccountPanel />
            <RealtimeHubSettingsPanel />
          </div>
        ) : activeCategory === "화면" ? (
        <div>
          <SectionHeader
            title="화면"
          />
          <fieldset className="mt-[var(--space-6)] border-0 p-0" disabled={isLoading}>
            <legend className="mb-[var(--space-3)] font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]">
              표시 밀도
            </legend>
            <div className="grid gap-[var(--space-3)] md:grid-cols-2">
              {options.map((option) => {
                const selected = displayDensity === option.value;
                const id = `display-density-${option.value}`;

                return (
                  <div key={option.value}>
                    <Radio
                      id={id}
                      name="display-density"
                      aria-label={option.label}
                      value={option.value}
                      checked={selected}
                      onChange={() => void setDisplayDensity(option.value)}
                      className="peer sr-only"
                    />
                    <label
                      htmlFor={id}
                      className={cn(
                        "block cursor-pointer rounded-[var(--radius-lg)] border bg-[var(--color-surface)] p-[var(--space-4)] peer-disabled:cursor-not-allowed peer-disabled:opacity-60 peer-focus-visible:outline-[length:var(--focus-ring-width)] peer-focus-visible:outline-solid peer-focus-visible:outline-[var(--color-primary)] peer-focus-visible:outline-offset-[var(--focus-ring-offset)]",
                        selected
                          ? "border-[var(--color-primary)] bg-[var(--color-primary-soft)]"
                          : "border-[var(--color-border)]",
                      )}
                    >
                      <span className="flex items-center justify-between font-[number:var(--font-weight-control)] text-[var(--color-text-strong)]">
                        {option.label}
                        {selected && (
                          <Check aria-hidden="true" className="size-[var(--icon-size)]" strokeWidth={1.75} />
                        )}
                      </span>
                      <span
                        className={cn(
                          "mt-[var(--space-1)] block font-[number:var(--font-weight-description)]",
                          selected
                            ? "text-[var(--color-text-default)]"
                            : "text-[var(--color-text-muted)]",
                        )}
                      >
                        {option.description}
                      </span>
                    </label>
                  </div>
                );
              })}
            </div>
          </fieldset>
        </div>
        ) : activeCategory === "앱 정보" ? (
          <BuildInfoPanel gateway={buildInfoGateway} />
        ) : activeCategory === "AI 연동" ? (
          <AiSettingsPanel gateway={aiGateway} />
        ) : activeCategory === "작업 방식" ? (
          <CodeRepositoriesPanel gateway={codeRepositoriesGateway} />
        ) : (
          <div>
            <SectionHeader
              title={activeCategory}
              description="이 설정은 이후 작업에서 연결합니다."
            />
          </div>
        )}
      </div>
    </section>
  );
}

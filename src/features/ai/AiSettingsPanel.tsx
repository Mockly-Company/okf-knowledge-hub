import { useEffect, useId, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { writeText } from "@tauri-apps/plugin-clipboard-manager";
import { isTauri } from "@tauri-apps/api/core";
import { Check, ChevronDown, Copy, Pencil } from "lucide-react";
import { SectionHeader } from "@/components/patterns/SectionHeader";
import { StatusBadge } from "@/components/patterns/StatusBadge";
import { Button, IconButton } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Tooltip } from "@/components/ui/tooltip";
import { StatusFeedback } from "@/components/ui/status-feedback";
import { FEEDBACK_DURATION_MS, PageToast, usePageToast } from "@/components/ui/page-toast";
import { useOptionalActiveProject } from "@/features/active-project/ActiveProjectProvider";
import type { AiGateway, TeamRules } from "./AiGateway";
import { aiKeys } from "./queryKeys";
import { TauriAiGateway } from "@/infrastructure/ai/TauriAiGateway";
import { RuleDiff } from "./RuleDiff";
import "./ai-settings.css";

const sharedGateway = new TauriAiGateway();
const install = "cargo install --path src-tauri --bin okhub-cli";
const jsonConfig = JSON.stringify({mcpServers:{okhub:{command:"okhub-cli",args:["mcp"]}}},null,2);
const clients = [
  {label:"Codex", path:"~/.codex/config.toml", config:'[mcp_servers.okhub]\ncommand = "okhub-cli"\nargs = ["mcp"]'},
  {label:"Claude Code", path:".mcp.json", config:jsonConfig},
  {label:"Antigravity / Cursor", path:"MCP 서버 설정 JSON", config:jsonConfig},
];
const noWrite = "편집하려면 저장소 쓰기 권한이 필요합니다.";
const rulesLimit = 200 * 1024;
const rulesSizeMessage = "규칙은 200 KB 이하로 작성해 주세요.";

function CopyBlock({content, label, action}:{content:string;label:string;action:string}) {
  const [status,setStatus] = useState<"copied"|"failed"|null>(null);
  useEffect(() => {
    if (status !== "copied") return;
    const timer = window.setTimeout(() => setStatus(null), 2000);
    return () => window.clearTimeout(timer);
  }, [status]);
  async function copy() {
    try {
      await (isTauri() ? writeText(content) : navigator.clipboard.writeText(content));
      setStatus("copied");
    } catch { setStatus("failed"); }
  }
  return <div className="ai-code-wrap">
    <pre className="ai-code" aria-label={label} tabIndex={0}>{content}</pre>
    <Tooltip content={status==="copied"?"복사됨":action}>
      <IconButton type="button" className="ai-icon" label={status==="copied"?"복사됨":action} onClick={() => void copy()}>
        {status==="copied"?<Check aria-hidden="true" strokeWidth={1.75}/>:<Copy aria-hidden="true" strokeWidth={1.75}/>}
      </IconButton>
    </Tooltip>
    <span role="status" className={status==="failed"?"ai-help":"sr-only"}>{status==="copied"?"복사됨":status==="failed"?"복사하지 못했습니다.":""}</span>
  </div>;
}

function StateBadge({configured}:{configured:boolean}) {
  return <StatusBadge tone={configured?"success":"neutral"}>{configured?"적용 중":"미설정"}</StatusBadge>;
}
function DisclosureIcon() { return <ChevronDown className="ai-chevron" aria-hidden="true" strokeWidth={1.75}/>; }

type Draft = {type:"team"|"app"; base:string|null; text:string; snapshot?:TeamRules; review:boolean; scope:string};
function errorCode(error:unknown): string | undefined {
  return typeof error==="object" && error!==null && "code" in error ? String(error.code) : undefined;
}
function message(error:unknown,fallback:string) {
  return typeof error==="object" && error!==null && "message" in error && typeof error.message==="string" ? error.message : fallback;
}

function saveRecovery(error: unknown): "compare"|"check"|"retry"|"edit"|"blocked" {
  const outcome = typeof error==="object" && error!==null && "details" in error &&
    typeof error.details==="object" && error.details!==null && "mutationOutcome" in error.details
    ? error.details.mutationOutcome : undefined;
  if(outcome==="unknown") return "check";
  switch(errorCode(error)){
    case "workspace_changed_since_preview": return "compare";
    case "workspace_invalid": return "edit";
    case "github_permission_denied":
    case "authentication_denied":
    case "authentication_expired":
    case "reauthentication_required":
    case "workspace_missing": return "blocked";
    case "local_settings_unavailable": return "retry";
    default: return outcome==="not_sent"?"retry":"check";
  }
}

export function AiSettingsPanel({gateway=sharedGateway}:{gateway?:AiGateway}) {
  const active = useOptionalActiveProject();
  const scope = active?.activeWorkspaceId ?? active?.activeWorkspace?.id ?? "default";
  const cache = useQueryClient();
  const inputId = useId();
  const [client,setClient] = useState(0);
  const [command,setCommand] = useState<string|null>(null);
  const [draft,setDraft] = useState<Draft|null>(null);
  const {toast,setToast} = usePageToast();
  const [ruleFeedback,setRuleFeedback] = useState<{text:string}|null>(null);
  useEffect(()=>{
    if(!ruleFeedback)return;
    const timeout=window.setTimeout(()=>setRuleFeedback(null),FEEDBACK_DURATION_MS);
    return ()=>window.clearTimeout(timeout);
  },[ruleFeedback]);
  const config = useQuery({queryKey:aiKeys.config,queryFn:()=>gateway.getConfig()});
  const team = useQuery({queryKey:["ai","teamRules",scope],queryFn:async ():Promise<TeamRules>=>{
    if(gateway.loadTeamRules) return gateway.loadTeamRules();
    const local=await gateway.resolveAgentsMd();
    return {content:local.content, repository:local.repository_full_name??"", repositoryId:"",head:"",template:"",canEdit:false};
  },retry:false});
  const common = useQuery({queryKey:aiKeys.appAgentsMd,queryFn:()=>gateway.resolveAppAgentsMd()});
  const commandSave = useMutation({mutationFn:(value:string)=>gateway.setConfig(value),onSuccess:(_,value)=>{
    cache.setQueryData(aiKeys.config,{cli_command:value});
    setCommand(null);
    setToast({tone:"success",text:"실행 명령을 저장했어요."});
    void cache.invalidateQueries({queryKey:aiKeys.config});
  },onError:()=>setToast({tone:"error",text:"실행 명령을 저장하지 못했어요. 다시 시도해 주세요."})});
  function finishRuleSave(value:Draft, text:string) {
    if(value.scope===scope){
      setDraft(null);
      setToast({tone:"success",text});
    }
    if(value.type==="team"){
      void cache.invalidateQueries({queryKey:["ai","teamRules",value.scope]});
      void cache.invalidateQueries({queryKey:aiKeys.agentsMd});
    } else void cache.invalidateQueries({queryKey:aiKeys.appAgentsMd});
  }
  const ruleSave=useMutation({retry:false,mutationFn:async (value:Draft)=>{
    if(value.scope!==scope) throw new Error("워크스페이스가 변경됐습니다.");
    if(value.type==="team" && value.snapshot && gateway.saveTeamRules) {
      await gateway.saveTeamRules(value.snapshot.repositoryId,value.snapshot.head,value.text);
    } else if(value.type==="app" && gateway.saveAppRules) {
      await gateway.saveAppRules(value.base,value.text);
    } else throw new Error("이 규칙을 저장할 수 없습니다.");
  },onMutate:()=>setRuleFeedback(null),
  onSuccess:(_,value)=>finishRuleSave(value,"규칙을 저장했어요."),
  onError:(error,value)=>{
    const action=saveRecovery(error);
    if(value.scope===scope&&action==="retry"){
      setRuleFeedback({text:message(error,"규칙을 저장하지 못했습니다.")});
    }
  }});
  useEffect(()=>{setDraft(null);setToast(null);setRuleFeedback(null);},[scope,setToast]);
  const recovery = ruleSave.isError?saveRecovery(ruleSave.error):null;
  const refreshReview = useMutation({mutationFn:async ({value,submitted}:{value:Draft;submitted?:string})=>{
    let latestDraft:Draft;
    if(value.type==="team"){
      if(!gateway.loadTeamRules) throw new Error("최신 규칙을 불러오지 못했습니다.");
      const latest=await gateway.loadTeamRules();
      if(latest.repositoryId!==value.snapshot?.repositoryId) throw new Error("규칙 저장소가 변경됐습니다.");
      latestDraft={...value,base:latest.content,snapshot:latest,review:true};
    } else {
      const latest=await gateway.resolveAppAgentsMd();
      latestDraft={...value,base:latest.content,review:true};
    }
    return {value:latestDraft,reflected:submitted!==undefined&&latestDraft.base===submitted&&value.text===submitted};
  },onSuccess:({value,reflected})=>{
    if(value.scope!==scope)return;
    ruleSave.reset();
    if(reflected)finishRuleSave(value,"규칙에 변경 내용이 반영되어 있습니다.");
    else setDraft(value);
  }});
  function openDraft(type:Draft["type"], text:string) {
    const base=(type==="team"?team.data?.content:common.data?.content)??null;
    setToast(null);setRuleFeedback(null);ruleSave.reset();refreshReview.reset();
    setDraft({type,base,text,review:false,scope,snapshot:type==="team"?team.data:undefined});
  }
  function rulePanel(type:Draft["type"]) {
    const isTeam=type==="team";
    const query=isTeam?team:common;
    const title=isTeam?"워크스페이스 규칙":"앱 공통 규칙";
    const content=query.data?.content??"";
    const configured=Boolean(content.trim());
    const canEdit=isTeam?Boolean(team.data?.canEdit&&gateway.saveTeamRules):Boolean(gateway.saveAppRules);
    return <details className="ai-disclosure">
      <summary id={isTeam?"ai-team-disclosure":"ai-common-disclosure"}>{title}{query.isSuccess&&<StateBadge configured={configured}/>}<DisclosureIcon/></summary>
      <div className="ai-disclosure-body" role="region" aria-label={title}>
        {query.isPending?<p role="status">불러오는 중</p>:query.isError?<StatusFeedback variant="field" tone="error">{title}을 불러오지 못했습니다.</StatusFeedback>:<>
          {configured?<div className="ai-code-wrap ai-rule-preview">
            <pre className="ai-code" aria-label={title+" 미리보기"} tabIndex={0}>{content}</pre>
            <Tooltip content={canEdit?"규칙 편집":noWrite}>
              <IconButton type="button" className="ai-icon" label={title+" 편집"} aria-disabled={!canEdit||undefined} onClick={()=>{if(canEdit)openDraft(type,content);}}>
                <Pencil aria-hidden="true" strokeWidth={1.75}/>
              </IconButton>
            </Tooltip>
          </div>:<>
            <p>{isTeam?"이 워크스페이스의 규칙이 없습니다.":"저장된 앱 공통 규칙이 없습니다."}</p>
            {!isTeam&&common.data?.template&&<pre className="ai-code" aria-label="기본 규칙 미리보기" tabIndex={0}>{common.data.template}</pre>}
            {canEdit&&<Button className="justify-self-start" type="button" onClick={()=>openDraft(type,isTeam?team.data?.template??"":(common.data?.template??""))}>{isTeam?"템플릿으로 만들기":"기본 규칙 사용"}</Button>}
          </>}
          <p className="ai-help">{isTeam?"이 워크스페이스에서 팀이 함께 사용하는 규칙입니다.":"이 기기의 모든 워크스페이스에서 사용하며, 변경 내용은 이 기기에만 저장됩니다."}</p>
          {isTeam&&!canEdit&&team.data?.repository&&<div className="ai-help">
            <p><strong>{team.data.repository}</strong> 관리자에게 쓰기 권한을 요청하세요.</p>
            <p>관리자는 저장소의 <strong>Settings → Collaborators &amp; teams</strong>에서 내 계정 또는 소속 팀을 찾아 역할을 <strong>Write 이상</strong>으로 변경할 수 있습니다.</p>
          </div>}
        </>}
      </div>
    </details>;
  }
  const currentCommand=command??config.data?.cli_command??"";
  const busy=ruleSave.isPending||refreshReview.isPending;
  const refreshNeeded=recovery==="compare"||recovery==="check";
  const ruleGuidance=refreshReview.isError?"최신 규칙을 불러오지 못했습니다.":
    recovery==="compare"?"다른 변경이 먼저 반영됐습니다.":recovery==="check"?"저장 결과를 확인하지 못했습니다.":
    recovery==="blocked"?message(ruleSave.error,"지금은 규칙을 저장할 수 없습니다."):
    recovery==="edit"&&draft?.review?message(ruleSave.error,rulesSizeMessage):
    draft?.type==="team"&&!draft.snapshot?.canEdit?noWrite:null;
  const changed=draft!==null&&draft.text!==(draft.base??"");
  const tooLarge=draft!==null&&new TextEncoder().encode(draft.text).length>rulesLimit;
  return <div className="ai-settings">
    <SectionHeader title="AI 연동"/>
    <section aria-label="외부 AI 앱 연결" className="ai-card">
      <h3>외부 AI 앱 연결</h3>
      <p className="ai-help">아래 명령으로 OkHub CLI를 설치한 뒤 연결 설정을 추가하세요.</p>
      <CopyBlock content={install} label="okhub-cli 설치 명령" action="설치 명령 복사"/>
      <div role="group" aria-label="연결할 AI 앱" className="flex flex-wrap gap-2">
        {clients.map((item,index)=><Button key={item.label} type="button" variant="secondary" aria-pressed={client===index} className={client===index?"ai-client-selected":undefined} onClick={()=>setClient(index)}>{item.label}</Button>)}
      </div>
      <p className="ai-help">설정 위치: {clients[client].path}</p>
      <CopyBlock key={client} content={clients[client].config} label="MCP 클라이언트 설정 예시" action="설정 복사"/>
      <p className="ai-help">앱 안의 AI 터미널은 별도 연결 없이 사용할 수 있습니다.</p>
    </section>
    <section className="ai-card" aria-label="AI 작업 규칙">
      <h3>AI 작업 규칙</h3>
      <div>{rulePanel("team")}{rulePanel("app")}</div>
    </section>
    <section className="ai-card">
      <details className="ai-disclosure ai-custom">
        <summary>사용자 지정 AI{config.isSuccess&&<StateBadge configured={Boolean(config.data.cli_command.trim())}/>}<DisclosureIcon/></summary>
        <div className="ai-disclosure-body">
          <label htmlFor={inputId}>실행 명령</label>
          <form className="ai-command-row" onSubmit={event=>{event.preventDefault();if(config.isSuccess&&!commandSave.isPending) commandSave.mutate(currentCommand);}}>
            <Input id={inputId} className="ai-command-input" value={currentCommand} placeholder="my-ai-cli" disabled={!config.isSuccess||commandSave.isPending} onChange={event=>{setCommand(event.target.value);commandSave.reset();}}/>
            <Button type="submit" variant="secondary" disabled={!config.isSuccess||commandSave.isPending} loading={commandSave.isPending}>저장</Button>
          </form>
          <p className="ai-help">다른 AI CLI를 사용할 때만 입력하세요.</p>
          {config.isError&&<StatusFeedback variant="field" tone="error">{message(config.error,"AI 설정을 불러오지 못했습니다.")}</StatusFeedback>}
        </div>
      </details>
    </section>
    <Dialog open={draft!==null&&draft.scope===scope} onOpenChange={open=>{if(!open&&!busy)setDraft(null);}}>
      {draft&&<DialogContent size={draft.review?"wide":"default"} aria-label={draft.review?"변경 내용 확인":"규칙 편집"} className={draft.review?"ai-settings-dialog ai-review":"ai-settings-dialog"} onCloseAutoFocus={event=>{if(document.activeElement instanceof HTMLElement&&document.activeElement.closest(".ai-settings"))return;event.preventDefault(); const el=document.getElementById(draft.type==="team"?"ai-team-disclosure":"ai-common-disclosure");el?.focus();}}>
        <DialogTitle>{draft.review?"변경 내용 확인":draft.type==="team"?"워크스페이스 규칙 편집":"앱 공통 규칙 편집"}</DialogTitle>
        <DialogDescription>{draft.type==="team"?"저장하면 팀 저장소의 규칙이 바로 변경됩니다.":"이 기기에만 저장합니다."}</DialogDescription>
        <div className="ai-editor-content">
          {draft.review?<RuleDiff before={draft.base??""} after={draft.text}/>:<>
            <label htmlFor={inputId+"-rules"}>규칙 내용</label>
            <textarea id={inputId+"-rules"} className="ai-rule-input" value={draft.text} aria-describedby={inputId+"-rules-limit"} aria-invalid={tooLarge||undefined} onChange={event=>{
              setDraft({...draft,text:event.target.value});
              if(recovery==="edit")ruleSave.reset();
            }}/>
            <p id={inputId+"-rules-limit"} className="ai-help" role={tooLarge?"alert":undefined}>{tooLarge?rulesSizeMessage:"최대 200 KB"}</p>
          </>}
        </div>
        <div className="ai-rule-feedback">
          {ruleGuidance?<StatusFeedback variant="field" tone="error">{ruleGuidance}</StatusFeedback>:
            <p role="status" className="m-0">{draft.review?ruleFeedback?.text:null}</p>}
        </div>
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="secondary" disabled={busy} onClick={()=>draft.review?setDraft({...draft,review:false}):setDraft(null)}>{draft.review?"이전":"취소"}</Button>
          {!draft.review?<Button type="button" disabled={!changed||tooLarge} onClick={()=>setDraft({...draft,review:true})}>변경 내용 확인</Button>:
            refreshNeeded?<Button type="button" loading={refreshReview.isPending} disabled={busy} onClick={()=>refreshReview.mutate({value:draft,submitted:recovery==="check"?ruleSave.variables?.text:undefined})}>
              {recovery==="check"?"저장 결과 확인":"최신 내용과 비교"}
            </Button>:
            <Button type="button" disabled={busy||tooLarge||!changed||recovery==="edit"||recovery==="blocked"||(draft.type==="team"&&!draft.snapshot?.canEdit)} loading={ruleSave.isPending} onClick={()=>ruleSave.mutate(draft)}>
              저장
            </Button>}
        </div>
      </DialogContent>}
    </Dialog>
    {draft===null&&<PageToast toast={toast}/>}
  </div>;
}

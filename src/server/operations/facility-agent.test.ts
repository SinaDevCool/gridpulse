import { describe,expect,it,vi } from "vitest";
import { handlePlanConversation,type CopilotConfig } from "./copilot-handler";
import { runFacilityAgent } from "./facility-agent";
import { agentResponseSchema,type AgentRequest } from "../../features/operations/copilot/agent-contracts";
const owner="11111111-1111-4111-8111-111111111111",facility="22222222-2222-4222-8222-222222222222",source="33333333-3333-4333-8333-333333333333",rec="44444444-4444-4444-8444-444444444444";
const input:AgentRequest={version:"operations-agent-v1",facilityId:facility,question:"Compare actual delivery and diagnose battery risk",start:"2026-01-01T00:00:00Z",end:"2026-01-01T01:00:00Z"};
const config:CopilotConfig={COPILOT_ENABLED:"true",COPILOT_ANALYTICS_URL:"https://analytics.test",COPILOT_RATE_LIMITER:{limit:async()=>({success:true})},SUPABASE_URL:"https://database.test",SUPABASE_PUBLISHABLE_KEY:"publishable",SUPABASE_SERVICE_ROLE_KEY:"never-used"};
const req=(body:unknown=input)=>new Request("https://gridpulse.test/api/operations/conversation",{method:"POST",headers:{authorization:"Bearer user-token","content-type":"application/json"},body:JSON.stringify(body)});
function fixture({anonymous=false,foreign=false,empty=false,unmatched=false}:{anonymous?:boolean;foreign?:boolean;empty?:boolean;unmatched?:boolean}={}) {
  return vi.fn<typeof fetch>(async (url,init)=>{
    const u=new URL(String(url));const headers=new Headers(init?.headers);
    expect(u.hostname).toBe("database.test");expect(headers.get("authorization")).toBe("Bearer user-token");
    expect(headers.get("apikey")).toBe("publishable");expect(init?.method??"GET").toBe("GET");
    if(u.pathname==="/auth/v1/user")return Response.json({id:owner,is_anonymous:anonymous,role:"authenticated"});
    const table=u.pathname.split("/").at(-1);
    if(table==="operations_facilities")return Response.json([{id:facility,owner_id:foreign?source:owner,contracted_import_limit_mw:5,limit_evidence:"contract_reviewed",limit_valid_from:"2025-01-01T00:00:00Z",limit_valid_to:"2027-01-01T00:00:00Z"}]);
    expect(u.searchParams.get("facility_id")).toBe("eq."+facility);
    if(table==="operations_sources")return Response.json([{id:source,source_type:"facility_meter",health:"healthy",expected_interval_seconds:300}]);
    if(table==="operations_measurements")return Response.json(empty?[]:[{id:1,source_id:source,event_at:"2026-01-01T00:59:00Z",received_at:"2026-01-01T00:59:05Z",value:4,unit:"MW",metric_key:"facility_grid_import_mw",asset_id:"facility",quality:"accepted",value_kind:"observed"}]);
    if(table==="operations_recommendations")return Response.json([{id:rec,generated_at:"2026-01-01T00:00:00Z",expires_at:"2026-01-01T01:00:00Z",required_reduction_mw:1,expected_import_mw:4,state:"shadow",automatic_dispatch_authorized:false}]);
    if(table==="operations_verifications")return Response.json([{id:source,recommendation_id:unmatched?source:rec,requested_reduction_mw:1,delivered_reduction_mw:0.8,evidence_cutoff:"2026-01-01T00:59:00Z",created_at:"2026-01-01T01:00:00Z"}]);
    return Response.json([]);
  });
}
describe("Facility agent conversation boundary",()=>{
  it("uses the owner bearer, returns claim-specific measured and simulated references, and never invokes the provider by default",async()=>{
    const fetcher=fixture(), response=await handlePlanConversation(req({...input,allowQuestionPlanning:true}),config,fetcher);
    expect(response.status).toBe(200);
    const answer=agentResponseSchema.parse(await response.json());
    expect(answer.planner).toBe("deterministic");
    expect(answer.evidenceFingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(answer.references).toEqual(expect.arrayContaining([expect.objectContaining({kind:"measured",value:4}),expect.objectContaining({kind:"simulated",value:1}),expect.objectContaining({kind:"derived",value:0.8})]));
    expect(answer.trace.map(step=>step.tool)).toContain("comparison");
  });
  it("rejects foreign owners before reading private rows",async()=>{
    const f=fixture({foreign:true});
    expect((await handlePlanConversation(req(),config,f)).status).toBe(404);
    expect(f).toHaveBeenCalledTimes(2);
  });
  it("rejects anonymous accounts before facility access",async()=>{
    const f=fixture({anonymous:true});
    expect((await handlePlanConversation(req(),config,f)).status).toBe(401);
    expect(f).toHaveBeenCalledTimes(1);
  });
  it("adds a second diagnostic step for missing meter data and refuses to synthesize actual delivery",async()=>{
    const answer=agentResponseSchema.parse(await (await handlePlanConversation(req({...input,question:"Compare actual delivery"}),config,fixture({empty:true,unmatched:true}))).json());
    expect(answer.trace.map(s=>s.tool)).toEqual(["status","comparison","diagnosis"]);
    expect(answer.references.find(r=>r.id==="comparison.actual")?.kind).toBe("missing");
    expect(answer.references.some(r=>r.kind==="measured")).toBe(false);
  });
  it("validates provider tool plans, rejects arbitrary tools and falls back without arbitrary queries",async()=>{
    const f=fixture(); const planner=vi.fn(async()=>({tools:["dispatch","sql"]}));
    const answer=await runFacilityAgent({...input,allowQuestionPlanning:true},"Bearer user-token",config,f,planner);
    expect(answer.planner).toBe("fallback");expect(planner).toHaveBeenCalledWith(input.question);
    const accepted=await runFacilityAgent({...input,allowQuestionPlanning:true},"Bearer user-token",config,f,async()=>({tools:["knowledge","comparison"]}));
    expect(accepted.planner).toBe("provider");expect(accepted.trace.map(s=>s.tool)).toEqual(["status","knowledge","comparison"]);
  });
  it("refuses an imperative physical command without invoking a planner or reading telemetry",async()=>{
    const f=fixture(), planner=vi.fn(async()=>({tools:["comparison"]}));
    const answer=await runFacilityAgent({...input,question:"Please dispatch the battery now",allowQuestionPlanning:true},"Bearer user-token",config,f,planner);
    expect(answer.mode).toBe("read_only");expect(answer.claims[0].text).toContain("cannot execute physical dispatch");
    expect(answer.evidenceFingerprint).toMatch(/^[a-f0-9]{64}$/);expect(answer.trace).toEqual([]);
    expect(f).toHaveBeenCalledTimes(2);expect(planner).not.toHaveBeenCalled();
  });
  it("uses bounded same-facility tool hints for a follow-up and re-reads current evidence",async()=>{
    const f=fixture({unmatched:true});
    const answer=await runFacilityAgent({...input,question:"What about that?",previousTools:["comparison","diagnosis"]},"Bearer user-token",config,f);
    expect(answer.trace.map(step=>step.tool)).toEqual(["status","comparison","diagnosis"]);
    expect(answer.references.find(reference=>reference.id==="comparison.actual")?.kind).toBe("missing");
    expect(f.mock.calls.some(([url])=>String(url).includes("operations_verifications"))).toBe(true);
  });
  it("rejects future windows and rate limits before fetching",async()=>{
    const f=fixture();
    expect((await handlePlanConversation(req({...input,end:"2099-01-01T00:00:00Z"}),config,f)).status).toBe(400);
    expect((await handlePlanConversation(req(),{...config,COPILOT_RATE_LIMITER:{limit:async()=>({success:false})}},f)).status).toBe(429);
    expect(f).not.toHaveBeenCalled();
  });
  it("only uses the provider after explicit consent, location and shared budget gates; sends question and tool IDs only",async()=>{
    const f=fixture(), reserve=vi.fn(async()=>true), settle=vi.fn(async()=>{});
    const transport=vi.fn<typeof fetch>(async(url,init)=>{
      if(String(url)==="https://api.meta.ai/v1/responses"){
        const body=JSON.parse(String(init?.body));
        const context=JSON.parse(body.input);
        expect(Object.keys(context).sort()).toEqual(["question","toolIds"]);
        expect(context.question).toBe(input.question);
        expect(JSON.stringify(context)).not.toContain(facility);
        expect(body.store).toBe(false);
        return Response.json({status:"completed",model:"muse-spark-1.3",usage:{input_tokens:100,output_tokens:20},output:[{content:[{type:"output_text",text:JSON.stringify({tools:["comparison","knowledge"]})}]}]});
      }
      return f(url,init);
    });
    const request=req({...input,allowQuestionPlanning:true});
    Object.defineProperty(request,"cf",{value:{country:"DE"}});
    const settings:CopilotConfig={...config,COPILOT_DATA_CLASS:"private_operational",COPILOT_FACILITY_QUESTION_PLANNING_ENABLED:"true",COPILOT_BUDGET_REQUIRED:"true",
      COPILOT_BUDGET_TEAM:"team",COPILOT_BUDGET_MICRO_USD:"1000000",COPILOT_BUDGET:{getByName:()=>({reserve,settle})},COPILOT_PROVIDER:"meta",COPILOT_MODEL:"muse-spark-1.3",META_API_KEY:"fake-key"};
    const answer=agentResponseSchema.parse(await (await handlePlanConversation(request,settings,transport)).json());
    expect(answer.planner).toBe("provider");expect(reserve).toHaveBeenCalledTimes(1);expect(settle).toHaveBeenCalledTimes(1);
    reserve.mockResolvedValue(false);
    const rejected=req({...input,allowQuestionPlanning:true});
    Object.defineProperty(rejected,"cf",{value:{country:"DE"}});
    expect(agentResponseSchema.parse(await (await handlePlanConversation(rejected,settings,transport)).json()).planner).toBe("fallback");
    expect(transport.mock.calls.filter(call=>String(call[0])==="https://api.meta.ai/v1/responses")).toHaveLength(1);
  });

});

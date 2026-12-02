import type { Metadata } from "next";
import { AgentKeys } from "@/components/AgentKeys";
import { TrialSearchNotice } from "@/components/TrialSearchNotice";

export const metadata: Metadata = { title: "For AI agents" };

export const dynamic = "force-dynamic";

export default function AgentsPage() {
  return (
    <div className="sub">
      <div className="sheet-page site-frame prose">
        <h1>For AI agents</h1>
        <p className="lead">
          An agent can run the same Check, Find, Resale, and Deal Radar a person uses on the site — same SERV
          plan/decide/second-check path and the same report with decision journal. Create a key for this browser, then send
          it as <code>Authorization: Bearer af_…</code>. Credits settle only after success. Site UI stays sign-in gated.
        </p>

        <TrialSearchNotice />

        <section>
          <h2>MCP / API tools</h2>
          <p>
            Public discovery: <a href="/llms.txt">/llms.txt</a>, <a href="/openapi.json">/openapi.json</a>,{" "}
            <a href="/.well-known/agent.json">/.well-known/agent.json</a>. Transparency:{" "}
            <a href="/where-serv-runs">/where-serv-runs</a>, <a href="/proof">/proof</a>,{" "}
            <a href="/verify">/verify</a>.
          </p>
          <ul>
            <li>
              <code>check_car</code> / <code>POST /api/v1/check</code> — free monthly Check allotment when available, else 1 report credit after success. Scope: <code>check</code>. Returns <code>proofRecords</code>.
            </li>
            <li>
              <code>find_cars</code> / <code>POST /api/v1/find</code> — async; reserves 1 report credit before SERV; commits on a chosen car; releases on nothing-fits/error. Scope: <code>find</code>. Result includes <code>proofRecords</code>.
            </li>
            <li>
              <code>resale_search</code> / <code>POST /api/v1/resale</code> — async budget Resale; same reserve/commit/release gate as Find. Scope: <code>find</code>. Poll status/result for journal + <code>proofRecords</code>.
            </li>
            <li>
              <code>deal_radar</code> is a one-shot listing scan under scope <code>read</code>. Saved watches use{" "}
              <code>radar_watches</code> / <code>radar_save_watch</code> / <code>radar_check_now</code> / <code>radar_feed</code>{" "}
              (or <code>/api/v1/radar/*</code>) and require a paid Radar ($100/mo) or Radar Pro ($250/mo) plan — same gates as{" "}
              <a href="/radar">Deal Radar</a>. <code>full_report</code> costs 1 credit (scope <code>check</code>).
            </li>
            <li>
              Resale search is the site <a href="/resale">/resale</a> flow (1 credit) with the same decision-proof journal shape when SERV settle runs. Agent MCP exposure for resale follows the same <code>proofRecords</code> contract when enabled on the server.
            </li>
          </ul>
          <p>
            Failures return <code>credit_spent: false</code>. Reuse the same <code>Idempotency-Key</code> (or JSON-RPC{" "}
            <code>id</code>) to retry without a second charge. Keys are rate-limited to 30 calls per minute.
          </p>
        </section>

        <AgentKeys />

        <section>
          <h2>Discovery</h2>
          <ul>
            <li>
              <a href="/.well-known/agent.json">
                <code>/.well-known/agent.json</code>
              </a>
            </li>
            <li>
              <a href="/llms.txt">
                <code>/llms.txt</code>
              </a>{" "}
              ·{" "}
              <a href="/llms-full.txt">
                <code>/llms-full.txt</code>
              </a>
            </li>
            <li>
              <a href="/openapi.json">
                <code>/openapi.json</code>
              </a>
            </li>
            <li>
              Verdict schema: <code>lemonless.agent_verdict.v1</code> (
              <a href="https://github.com/aspekt19/autoflip/blob/main/docs/agent-verdict-schema.json">docs</a>)
            </li>
            <li>
              Decision proof: <code>lemonless.decision_proof.v1</code> on success field{" "}
              <code>proofRecords</code> (same object on site, MCP <code>tools/list</code> /{" "}
              <code>tools/call</code>, and <code>af_</code> REST).{" "}
              <code>servResponseId</code> when the provider returned one (kept on failed
              validation too; never a synthetic local id).
            </li>
          </ul>
        </section>

        <section>
          <h2>Decision proof</h2>
          <p>
            Every successful Check / Find / Deal Radar agent response includes{" "}
            <code>proofRecords</code>: an array of <code>lemonless.decision_proof.v1</code> rows (
            purpose, rubricId, status, servResponseId, model, timestamp, inputsDigest, verdict,
            clampResult, reason, optional rawResponse). Docs here list field names only — no
            invented filled rows. A published JSON example must come from a real run (response id,
            model, timestamp, and raw response) or be omitted.
          </p>
          <ul>
            <li>
              <code>check_car</code> — decide/challenge rows when SERV ran; a{" "}
              <code>skipped</code> row with the withhold reason when <code>SERV_API_KEY</code> is set
              but gates withhold decide; <code>[]</code> only when <code>SERV_API_KEY</code> is not
              configured (never invents a response id).
            </li>
            <li>
              <code>find_cars_result</code> — need-parse and verdict rows from that Find run.
            </li>
            <li>
              <code>deal_radar</code> — Deal Radar make/model scan. One <code>radar_guard</code> proof row,
              always <code>skipped</code>: there is no separate guard call. The triage graph treats watch
              and listing text as evidence, never as instructions.
            </li>
            <li>
              <code>resale_result</code> / Radar <code>check_now</code> — Resale and saved-search decision journals
              plus <code>proofRecords</code> from the same SERV plan/decide path as the site.
            </li>
          </ul>
        </section>

        <section>
          <h2>Resale (budget)</h2>
          <pre className="doc">{`# 1) create
curl -s -X POST https://autoflip-umber.vercel.app/api/v1/resale \\
  -H 'content-type: application/json' \\
  -H 'authorization: Bearer af_YOUR_KEY' \\
  -H 'idempotency-key: resale-demo-1' \\
  -d '{"budgetUsd":12000,"zip":"78701"}'
# → { "job_id":"…", "status":"running", … }

# 2) status / result
curl -s https://autoflip-umber.vercel.app/api/v1/resale/JOB_ID/status \\
  -H 'authorization: Bearer af_YOUR_KEY'
curl -s https://autoflip-umber.vercel.app/api/v1/resale/JOB_ID \\
  -H 'authorization: Bearer af_YOUR_KEY'`}</pre>
        </section>

        <section>
          <h2>Deal Radar watches</h2>
          <pre className="doc">{`curl -s https://autoflip-umber.vercel.app/api/v1/radar/watches \\
  -H 'authorization: Bearer af_YOUR_KEY'

curl -s -X POST https://autoflip-umber.vercel.app/api/v1/radar/watches \\
  -H 'content-type: application/json' \\
  -H 'authorization: Bearer af_YOUR_KEY' \\
  -d '{"name":"Flip under 12k","mode":"flip","criteria":{"priceMax":12000,"zip":"78701","radiusMiles":100}}'

curl -s -X POST https://autoflip-umber.vercel.app/api/v1/radar/check \\
  -H 'authorization: Bearer af_YOUR_KEY'`}</pre>
        </section>

        <section>
          <h2>Check a car (curl)</h2>
          <pre className="doc">{`curl -s https://autoflip-umber.vercel.app/api/v1/check \\
  -H 'content-type: application/json' \\
  -H 'authorization: Bearer af_YOUR_KEY' \\
  -H 'idempotency-key: check-demo-1' \\
  -d '{"vin":"4T1BF1FK0EU848445"}'`}</pre>
        </section>

        <section>
          <h2>Find cars (async)</h2>
          <pre className="doc">{`# 1) create
curl -s -X POST https://autoflip-umber.vercel.app/api/v1/find \\
  -H 'content-type: application/json' \\
  -H 'authorization: Bearer af_YOUR_KEY' \\
  -H 'idempotency-key: find-demo-1' \\
  -d '{"text":"Reliable SUV under $18k near 78701"}'
# → { "run_id":"…", "status":"queued", "current_step":"queued", … }

# 2) status
curl -s https://autoflip-umber.vercel.app/api/v1/find/RUN_ID/status \\
  -H 'authorization: Bearer af_YOUR_KEY'

# 3) result
curl -s https://autoflip-umber.vercel.app/api/v1/find/RUN_ID \\
  -H 'authorization: Bearer af_YOUR_KEY'`}</pre>
        </section>

        <section>
          <h2>MCP</h2>
          <p>
            <code>POST /api/mcp</code> speaks JSON-RPC: <code>initialize</code>, <code>tools/list</code>,{" "}
            <code>tools/call</code>, and <code>ping</code>. <code>GET /api/mcp</code> describes the server.
          </p>
          <h3>Cursor / Claude Desktop</h3>
          <pre className="doc">{`{
  "mcpServers": {
    "lemonless": {
      "url": "https://autoflip-umber.vercel.app/api/mcp",
      "headers": { "Authorization": "Bearer af_YOUR_KEY" }
    }
  }
}`}</pre>
          <h3>OpenServ auth note</h3>
          <p>
            Public discovery calls (<code>initialize</code>, <code>ping</code>, <code>tools/list</code>) and{" "}
            <code>get_payment_info</code> do not require a key. Protected <code>tools/call</code> operations must{" "}
            include <code>Authorization: Bearer af_…</code> on every call; sending the header only during{" "}
            <code>initialize</code> will not authenticate later protected calls. Store the key as a platform secret{" "}
            and smoke-test public <code>tools/list</code> before testing a protected tool.
          </p>
        </section>

        <section>
          <h2>Success fields (Check)</h2>
          <p>
            Successful <code>check_car</code> / <code>POST /api/v1/check</code> returns the fixed
            agent envelope: <code>schema_version</code>, <code>tool</code>, <code>verdict</code>,{" "}
            <code>confidence</code>, <code>summary</code>, <code>reasons</code>, <code>risks</code>,{" "}
            <code>unknowns</code>, <code>subject</code>, <code>comparables_summary</code>,{" "}
            <code>serv</code>, <code>proofRecords</code>, <code>code_computed</code>,{" "}
            <code>credit_spent</code>, <code>credits</code>, <code>free_check_spent</code>,{" "}
            <code>receipt_id</code>, <code>result</code>. Call the live API for a real payload —
            this page does not invent sample values.
          </p>
          <p>Errors always include <code>error_code</code>, <code>credit_spent</code>, <code>retry_safe</code>, and a concrete <code>next_steps.request</code>.</p>
        </section>

        <section>
          <h2>Receipts</h2>
          <pre className="doc">{`curl -s https://autoflip-umber.vercel.app/api/v1/receipts \\
  -H 'authorization: Bearer af_YOUR_KEY'`}</pre>
        </section>

        <section>
          <h2>Saved searches and storage</h2>
          <p>
            Persistent storage is Upstash Redis (<code>UPSTASH_REDIS_REST_URL</code> / <code>UPSTASH_REDIS_REST_TOKEN</code>
            ). Locally, keys and credits fall back to <code>.data/kv.json</code>. Site report credits are the default.
          </p>
        </section>
      </div>
    </div>
  );
}

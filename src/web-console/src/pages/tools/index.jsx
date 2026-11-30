import { useTools } from "./useTools.js";
import { RequestForm } from "./RequestForm.jsx";
import { ResponsePanel } from "./ResponsePanel.jsx";
import { Loading } from "../../components/ui.jsx";

// Ordered as a person reaches for them: web tools first, then a tab's
// life cycle (open → load → read → act), then the rarer window controls.
const TOOL_GROUPS = [
  ["Web", "search, fetch, screenshots", (n) => n.startsWith("web_")],
  ["Browsers", "which browsers exist", (n) => n === "list_browsers"],
  ["Tabs", "open, list, close", (n) => n.startsWith("Target.")],
  ["Page", "load and history", (n) => n.startsWith("Page.")],
  ["Read", "DOM and scripts", (n) => n.startsWith("DOM.") || n.startsWith("Runtime.")],
  ["Act", "mouse and keyboard", (n) => n.startsWith("Input.")],
  ["Network", "requests seen", (n) => n.startsWith("Network.")],
  ["Window", "size and focus", (n) => n.startsWith("Browser.")],
];

function groupTools(tools) {
  const groups = TOOL_GROUPS.map(([label, hint, pred]) => ({ label, hint, tools: tools.filter((tool) => pred(tool.name)) }));
  const other = tools.filter((tool) => !TOOL_GROUPS.some(([, , pred]) => pred(tool.name)));
  if (other.length) groups.push({ label: "Other", hint: "", tools: other });
  return groups.filter((group) => group.tools.length);
}

function Tools() {
  const {
    tools,
    toolName,
    activeTool,
    props,
    form,
    response,
    running,
    loading,
    error,
    browserOptions,
    selectTool,
    setValue,
    run,
  } = useTools();

  return (
    <section className="tools">
      {error ? (
        <div className="tools-error">{error}</div>
      ) : loading ? (
        <Loading>Loading tools…</Loading>
      ) : (
        <>
          <nav className="tool-groups" aria-label="Tools">
            {groupTools(tools).map((group) => (
              <div key={group.label} className="tool-group">
                <span className="tool-group-tag" title={group.hint || undefined}>{group.label}</span>
                <div className="tool-group-chips">
                  {group.tools.map((tool) => (
                    <button
                      key={tool.name}
                      className={"tool-chip" + (tool.name === toolName ? " active" : "")}
                      aria-pressed={tool.name === toolName}
                      onClick={() => selectTool(tool)}
                      title={tool.description}
                    >
                      {tool.name}
                    </button>
                  ))}
                </div>
              </div>
            ))}
          </nav>
          {activeTool && (
            <div className="workspace">
              <RequestForm
                activeTool={activeTool}
                props={props}
                form={form}
                running={running}
                browserOptions={browserOptions}
                onChange={setValue}
                onRun={run}
              />
              <ResponsePanel
                response={response}
                toolName={toolName}
              />
            </div>
          )}
        </>
      )}
    </section>
  );
}
export { Tools };
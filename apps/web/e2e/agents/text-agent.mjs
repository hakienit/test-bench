// Stand-in for an agent CLI in the browser tests: answers by scenario, no tools, no network.
let prompt = "";
process.stdin.on("data", (chunk) => (prompt += chunk));
process.stdin.on("end", () => {
  const step = { action: "Open the checkout", expected: "The total shows" };
  const item = (key, title) => ({ key, title, folder: "Checkout", priority: "high", category: "functional", preconditions: [], steps: [step], tags: ["ai"], requirementKeys: [] });
  if (prompt.includes("Write manual test cases"))
    console.log(JSON.stringify({ cases: [item("CHK-01", "Checkout shows the total"), item("CHK-02", "Checkout rejects an empty cart")] }));
  else if (prompt.includes("triaging"))
    console.log(JSON.stringify({ items: [{ caseId: "SUM02", category: "defect", rationale: "Arithmetic is wrong.", nextStep: "File a bug." }] }));
  else console.log(JSON.stringify({ gaps: [] }));
});

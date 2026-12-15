export async function loadActiveProposals(api) {
  const pageSize = 100;
  const seen = new Set();
  const active = [];
  for (let offset = 0; ; offset += pageSize) {
    const { proposals } = await api('GET', `/api/governance/proposals?status=active&limit=${pageSize}&offset=${offset}`);
    let newCount = 0;
    for (const proposal of proposals) {
      if (seen.has(proposal.pr_number)) continue;
      seen.add(proposal.pr_number);
      newCount++;
      // Older servers ignore filtering and pagination. Keep their active rows only.
      if (proposal.status === 'open' || proposal.status === 'blocked_guardrail') active.push(proposal);
    }
    if (proposals.length < pageSize || newCount === 0) return active;
  }
}

/**
 * Read-only: lists descriptions that disagree across modules (see description-report.service.ts).
 * Writes nothing. Usage: npx tsx scripts/report-description-conflicts.ts [projectId] [--json]
 */
import { prisma } from '../src/config/prisma';
import { findDescriptionConflicts } from '../src/services/description-report.service';

(async () => {
  const args = process.argv.slice(2);
  const projectId = args.find((a) => !a.startsWith('--'));
  const rows = await findDescriptionConflicts(projectId);
  if (args.includes('--json')) {
    console.log(JSON.stringify(rows, null, 2));
  } else {
    console.log(`${rows.length} description conflict(s)${projectId ? ` in project ${projectId}` : ''}`);
    for (const r of rows) {
      console.log(
        `[${r.kind}/${r.problem}] ${r.master.table} ${r.master.label}: "${r.master.text}"  vs  ${r.copy.table} ${r.copy.label}: "${r.copy.text}"`,
      );
    }
  }
  await prisma.$disconnect();
})().catch((e) => {
  console.error(e);
  process.exit(1);
});

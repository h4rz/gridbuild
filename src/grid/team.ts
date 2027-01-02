// Whether this machine works in a team, and how it reaches the job list: directly on the machine in charge, over SSH from the others.
import { join } from 'node:path';
import { keyStamp } from '../app-keys.ts';
import { gridbuildHome } from '../config.ts';
import type { Exec } from '../exec.ts';
import type { Fleet } from '../fleet.ts';
import { sshToMachineInCharge } from '../machines/ssh.ts';
import { jobList, type JobList } from './jobs.ts';
import { localGrid, sshGrid, type Grid } from './messages.ts';

export interface Team {
  grid: Grid;
  /** This machine's name. */
  me: string;
  inCharge: string;
  /** The list itself, on the machine in charge only. */
  jobs?: JobList;
  /** Shorter waits, for tests. In milliseconds. */
  pace?: { renew?: number; retry?: number; tend?: number };
}

/** The list, on the machine in charge. */
export const openJobs = (): JobList => jobList(join(gridbuildHome(), 'grid.db'), { keyStamp });

/** Undefined for one machine on its own, and for a repo the team doesn't work on. */
export function findTeam(exec: Exec, fleet: Fleet, repo?: string): Team | undefined {
  const { thisMachine: me, inCharge } = fleet;
  if (!me || !inCharge || fleet.machines.length < 2) return undefined;
  if (repo && !fleet.repos.some((r) => r.toLowerCase() === repo.toLowerCase())) return undefined;
  if (me === inCharge) {
    const jobs = openJobs();
    return { grid: localGrid(jobs, me), me, inCharge, jobs };
  }
  const to = sshToMachineInCharge(fleet);
  return to && { grid: sshGrid(exec, to), me, inCharge };
}

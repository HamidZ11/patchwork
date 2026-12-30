import type { TestProject } from 'vitest/node';
import { setupSuiteDatabase } from '@patchwork/db/testing';

export default async function setup(project: TestProject): Promise<void> {
  await setupSuiteDatabase(project.config.env.DATABASE_URL);
}

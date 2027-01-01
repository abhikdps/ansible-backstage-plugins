import { ConfigReader } from '@backstage/config';
import { createGitLivePolicy } from './liveGit';
import { supportsLiveSync } from '../liveSync/capability';

const deployment = {
  ansible: { portal: { settings: { enabled: true } } },
  backend: {
    database: {
      client: 'better-sqlite3',
      connection: ':memory:',
      plugin: { catalog: { connection: { filename: 'catalog.sqlite' } } },
    },
  },
  integrations: {
    github: [{ host: 'github.example.test' }],
    gitlab: [{ host: 'gitlab.example.test' }],
  },
};

it.each(['content', 'rhaap'])(
  'seeds both Git sources from the %s configuration and preserves their identities',
  root => {
    const operator = new ConfigReader(deployment);
    const effective = ConfigReader.fromConfigs([
      {
        context: 'saved settings',
        data: {
          catalog: {
            providers: {
              [root]: {
                development: {
                  sync: {
                    ansibleGitContents: {
                      enabled: true,
                      schedule: {
                        frequency: { minutes: 30 },
                        timeout: { minutes: 5 },
                      },
                      providers: {
                        github: [
                          {
                            name: 'github.example.test',
                            host: 'github.example.test',
                            orgs: [{ name: 'alpha', branches: ['release'] }],
                          },
                        ],
                        gitlab: [
                          {
                            name: 'gitlab.example.test',
                            host: 'gitlab.example.test',
                            orgs: [
                              {
                                name: 'beta/team',
                                schedule: {
                                  frequency: { minutes: 60 },
                                  timeout: { minutes: 7 },
                                },
                              },
                            ],
                          },
                        ],
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
      { context: 'operator', data: operator.get() },
    ]);
    const policy = createGitLivePolicy(effective, operator);
    const initial = policy.resolve(policy.seed).sources;
    const githubId = 'development:github:github-example-test:alpha';
    const gitlabId = 'development:gitlab:gitlab-example-test:beta-team';
    expect([...initial.keys()]).toEqual([githubId, gitlabId]);
    expect(initial.get(githubId)?.schedule.interval).toBe(1800000);
    expect(initial.get(gitlabId)?.schedule.timeout).toBe(420000);
    const scheduled = policy.resolve({ ...policy.seed, frequency: 45 }).sources;
    expect(scheduled.get(githubId)?.fingerprint).toBe(
      initial.get(githubId)?.fingerprint,
    );
    const sources = policy.seed.sources as Record<string, unknown>[];
    const filtered = policy.resolve({
      ...policy.seed,
      sources: [{ ...sources[0], branches: 'main' }, sources[1]],
    }).sources;
    expect(filtered.get(githubId)?.fingerprint).not.toBe(
      initial.get(githubId)?.fingerprint,
    );
    expect(filtered.get(gitlabId)).toEqual(initial.get(gitlabId));
  },
);

it('enables live settings with persistent storage and preserves replica-local schedules', () => {
  expect(
    supportsLiveSync(new ConfigReader(deployment), 'ansibleGitContents'),
  ).toBe(true);
  expect(supportsLiveSync(new ConfigReader(deployment), 'pahCollections')).toBe(
    true,
  );
  const catalog = {
    providers: {
      content: {
        development: {
          sync: { ansibleGitContents: { schedule: { scope: 'local' } } },
        },
      },
    },
  };
  const config = new ConfigReader({ ...deployment, catalog });
  expect(supportsLiveSync(config, 'ansibleGitContents')).toBe(false);
  expect(supportsLiveSync(config, 'pahCollections')).toBe(true);
});

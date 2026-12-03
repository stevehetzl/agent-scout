#!/usr/bin/env node
// Creates the research agent, the finder agent (which suggests items for a list) and their cloud
// environment on Claude Managed Agents, or updates them to the current definitions in
// lib/research-agent.ts. Run by hand, never by CI:
//
//   node scripts/setup-agent.mjs --dry-run   # print what it would send, call nothing
//   node scripts/setup-agent.mjs             # create or update
//
// Reads ANTHROPIC_API_KEY, DOCKET_AGENT_ID, DOCKET_FINDER_AGENT_ID and DOCKET_ENVIRONMENT_ID from
// .env.local (or the environment). What has no id is created and its id printed; what has one is
// updated (an agent gets a new version).

import { existsSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import {
    finderAgentDefinition,
    researchAgentDefinition,
    researchEnvironmentDefinition
} from '../lib/research-agent.ts';

const dryRun = process.argv.includes('--dry-run');

if (existsSync('.env.local')) process.loadEnvFile('.env.local');

const agentId = process.env.DOCKET_AGENT_ID?.trim() || undefined;
const finderId = process.env.DOCKET_FINDER_AGENT_ID?.trim() || undefined;
const environmentId = process.env.DOCKET_ENVIRONMENT_ID?.trim() || undefined;
const agent = researchAgentDefinition();
const finder = finderAgentDefinition();
const environment = researchEnvironmentDefinition();

if (dryRun) {
    console.log(
        environmentId
            ? `Would update environment ${environmentId} with:`
            : 'Would create an environment with:'
    );
    console.log(JSON.stringify(environment, null, 2));
    console.log(agentId ? `\nWould update agent ${agentId} with:` : '\nWould create an agent with:');
    console.log(JSON.stringify(agent, null, 2));
    console.log(
        finderId ? `\nWould update finder agent ${finderId} with:` : '\nWould create a finder agent with:'
    );
    console.log(JSON.stringify(finder, null, 2));
    process.exit(0);
}

if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set: put it in .env.local (see .env.example).');
    process.exit(1);
}

const client = new Anthropic();

/** Updates the agent with this id to `definition` (a new version), or creates it with no id. */
async function upsertAgent(id, definition) {
    if (id) {
        const current = await client.beta.agents.retrieve(id);
        const result = await client.beta.agents.update(id, { ...definition, version: current.version });
        console.log(
            `Updated ${definition.name} ${result.id}: version ${current.version} -> ${result.version}.`
        );
        return result;
    }
    const result = await client.beta.agents.create(definition);
    console.log(`Created ${definition.name} ${result.id} (version ${result.version}).`);
    return result;
}

try {
    let envResult;
    if (environmentId) {
        // Brings an existing environment in line, networking included (e.g. one created with
        // `limited` networking before #15, under which web search and web fetch found nothing).
        try {
            envResult = await client.beta.environments.update(environmentId, environment);
        } catch (error) {
            if (error?.errorCode === 'environment_update_disabled') {
                console.error(
                    `Environment ${environmentId} can't be updated (updates are turned off for this organization).\n` +
                        'Create a new one instead: remove DOCKET_ENVIRONMENT_ID from .env.local, run this script\n' +
                        'again, and put the new DOCKET_ENVIRONMENT_ID it prints in .env.local and in Vercel.'
                );
                process.exit(1);
            }
            throw error;
        }
        const networking = envResult.config?.networking?.type;
        console.log(`Updated environment ${envResult.id} (networking: ${networking ?? 'unknown'}).`);
        if (networking !== environment.config.networking.type) {
            console.error(
                `Environment ${envResult.id} still has ${networking ?? 'unknown'} networking, not ` +
                    `${environment.config.networking.type}: web search and web fetch may find nothing.\n` +
                    'Create a new one: remove DOCKET_ENVIRONMENT_ID from .env.local, run this script again, and put\n' +
                    'the new DOCKET_ENVIRONMENT_ID it prints in .env.local and in Vercel.'
            );
            process.exit(1);
        }
    } else {
        envResult = await client.beta.environments.create(environment);
        console.log(`Created environment ${envResult.id}.`);
    }

    const agentResult = await upsertAgent(agentId, agent);
    const finderResult = await upsertAgent(finderId, finder);

    if (!agentId || !finderId || !environmentId) {
        console.log('\nPut these in .env.local and in the Vercel project settings:\n');
        console.log(`DOCKET_AGENT_ID=${agentResult.id}`);
        console.log(`DOCKET_FINDER_AGENT_ID=${finderResult.id}`);
        console.log(`DOCKET_ENVIRONMENT_ID=${envResult.id}`);
    }
} catch (error) {
    // The SDK's errors carry the status and message, never the key.
    const status = error instanceof Anthropic.APIError ? ` (${error.status})` : '';
    console.error(`Setup failed${status}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}

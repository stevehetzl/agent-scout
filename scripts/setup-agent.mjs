#!/usr/bin/env node
// Creates the research agent and its cloud environment on Claude Managed Agents, or updates them
// to the current definition in lib/research-agent.ts. Run by hand, never by CI:
//
//   node scripts/setup-agent.mjs --dry-run   # print what it would send, call nothing
//   node scripts/setup-agent.mjs             # create or update
//
// Reads ANTHROPIC_API_KEY, SCOUT_AGENT_ID and SCOUT_ENVIRONMENT_ID from .env.local (or the
// environment). With no ids it creates the agent and the environment and prints their ids; with
// ids it updates them (the agent gets a new version).

import { existsSync } from 'node:fs';
import Anthropic from '@anthropic-ai/sdk';
import { researchAgentDefinition, researchEnvironmentDefinition } from '../lib/research-agent.ts';

const dryRun = process.argv.includes('--dry-run');

if (existsSync('.env.local')) process.loadEnvFile('.env.local');

const agentId = process.env.SCOUT_AGENT_ID?.trim() || undefined;
const environmentId = process.env.SCOUT_ENVIRONMENT_ID?.trim() || undefined;
const agent = researchAgentDefinition();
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
    process.exit(0);
}

if (!process.env.ANTHROPIC_API_KEY) {
    console.error('ANTHROPIC_API_KEY is not set: put it in .env.local (see .env.example).');
    process.exit(1);
}

const client = new Anthropic();

try {
    let envResult;
    if (environmentId) {
        envResult = await client.beta.environments.update(environmentId, environment);
        console.log(`Updated environment ${envResult.id}.`);
    } else {
        envResult = await client.beta.environments.create(environment);
        console.log(`Created environment ${envResult.id}.`);
    }

    let agentResult;
    if (agentId) {
        const current = await client.beta.agents.retrieve(agentId);
        agentResult = await client.beta.agents.update(agentId, { ...agent, version: current.version });
        console.log(`Updated agent ${agentResult.id}: version ${current.version} -> ${agentResult.version}.`);
    } else {
        agentResult = await client.beta.agents.create(agent);
        console.log(`Created agent ${agentResult.id} (version ${agentResult.version}).`);
    }

    if (!agentId || !environmentId) {
        console.log('\nPut these in .env.local and in the Vercel project settings:\n');
        console.log(`SCOUT_AGENT_ID=${agentResult.id}`);
        console.log(`SCOUT_ENVIRONMENT_ID=${envResult.id}`);
    }
} catch (error) {
    // The SDK's errors carry the status and message, never the key.
    const status = error instanceof Anthropic.APIError ? ` (${error.status})` : '';
    console.error(`Setup failed${status}: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
}

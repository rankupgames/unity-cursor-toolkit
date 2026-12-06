import * as fs from 'fs';
import * as path from 'path';
import type { PipelineAuditClassification } from './pipelineAudit';

export const PIPELINE_EXECUTION_VERSION = '1.0.1';
export const PIPELINE_EXECUTION_CLI = '1.0.0';
export const PIPELINE_CATALOG_PAGE_SIZE = 50;
export const PIPELINE_SDK_ASSEMBLY = 'Unity.Pipeline.Editor';

// Verified against the official UPM archive and the imported native proof package.
export const PIPELINE_EXECUTION_SOURCES = {
	'Runtime/CommandExecution/CommandRegistry/CommandRegistry.cs': 'bbf3e528940e237cd9bc1b78515c8106acbc57fda0e1d4145af185a0c1b6529b',
	'Runtime/CommandExecution/CommandRegistry/CommandIndex.cs': 'd9ae5ff7d45e050cb1a71326b2ec583cb2bcc0f313c021088251e88c7b8f125a',
	'Runtime/Common/BasePipelineServer.cs': 'ec651fcdb633634f88f1f45cfa0cd34e6434070c0eceb1672ea50ebc1f1064bc',
	'Editor/Commands/EditorStatusCommand.cs': 'bdd1d4fca1443aebecd0de6de3c457e2bf492315cef44efcdb541555525792dd',
	'Editor/Commands/Authoring/AuthoringConfigCommands.cs': '4d2e2ad3b654f6b48e17744aa18179eb3af797db146fc284d6cd2d11060ba22b',
	'Editor/Commands/Assets/TextFileCommands.cs': '10d00c8f033d884ffce78044d3d551f0bad85f0aace12820fbc897008238a0ed',
	'Editor/Commands/Navigation/NavigationCommands.cs': 'bf4e2decb701ea3477a2ebf8f508d8fc01e4e99a9f2a5f02a1c7fb011105bf26',
	'Editor/Commands/Assets/AssetCommands.cs': '79d05fdc92a336e28861b3c370a7b63a1cfe70bc420ccfacd0d94da0340f010d'
};

type Parameter = readonly [name: string, type: string, required: boolean];
export interface PipelineCommandReview {
	classification: PipelineAuditClassification;
	parameters?: readonly Parameter[];
}

/** Parameters are an execution prerequisite. Reviewed refusals have no dispatch schema. */
export const PIPELINE_COMMAND_REVIEWS = new Map<string, PipelineCommandReview>([
	['editor.status', { classification: 'read_only', parameters: [] }],
	['authoring.get_root', { classification: 'read_only', parameters: [] }],
	['gameobject.get_selection', { classification: 'read_only', parameters: [] }],
	['gameobject.set_selection', { classification: 'mutating', parameters: [['instance-ids', 'ObjectId[]', false], ['paths', 'String[]', false]] }],
	['asset.read_text', { classification: 'read_only', parameters: [['path', 'String', true], ['max-bytes', 'Int32', false]] }],
	['asset.delete', { classification: 'destructive', parameters: [['asset', 'ObjectRef', true], ['confirm', 'Boolean', false], ['dry-run', 'Boolean', false]] }],
	['authoring.set_root', { classification: 'escape', parameters: [['root', 'String', true]] }],
	['asset.write_text', { classification: 'escape' }],
	['editor.search', { classification: 'escape' }],
	['script.eval', { classification: 'escape' }],
	['script.run', { classification: 'escape' }]
]);

export function samePipelinePath(left: string, right: string): boolean {
	return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

/** Keep authored paths inside the verified project, without symlinks or junctions. */
function assetStat(projectPath: string, value: unknown, directory = false): fs.BigIntStats | null {
	if (typeof value !== 'string' || value.length > 512 || !value.startsWith('Assets/')
		|| /[\x00-\x1f\\:<>"*?|]/.test(value) || value.split('/').some(part => !part || /[. ]$/.test(part))) { return null; }
	try {
		const expected = path.join(projectPath, ...value.split('/'));
		const stat = fs.lstatSync(expected, { bigint: true });
		return samePipelinePath(fs.realpathSync(expected), expected) && (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n)
			? stat : null;
	} catch { return null; }
}

function verifiedAsset(projectPath: string, value: unknown, directory = false): value is string {
	return assetStat(projectPath, value, directory) !== null;
}

export function pipelineDeletionIdentity(projectPath: string, asset: unknown): string | null {
	const stat = assetStat(projectPath, asset);
	return stat ? [stat.dev, stat.ino, stat.birthtimeNs, stat.mtimeNs, stat.ctimeNs, stat.size].join(':') : null;
}

/** Build only literal arguments for reviewed handlers. An empty array is a valid selection clear. */
export function pipelineCommandArguments(command: string, args: Record<string, unknown>, projectPath: string): string[] | null {
	switch (command) {
		case 'asset.read_text':
			if (Object.keys(args).some(key => key !== 'path' && key !== 'max-bytes') || !verifiedAsset(projectPath, args.path)) { return null; }
			if (args['max-bytes'] !== undefined && (!Number.isInteger(args['max-bytes']) || Number(args['max-bytes']) < 1 || Number(args['max-bytes']) > 65536)) { return null; }
			return ['--path', args.path, '--max-bytes', String(args['max-bytes'] ?? 65536)];
		case 'authoring.set_root':
			return Object.keys(args).every(key => key === 'root' || key === 'confirm')
				&& (args.confirm === undefined || typeof args.confirm === 'boolean') && verifiedAsset(projectPath, args.root, true)
				? ['--root', args.root] : null;
		case 'asset.delete':
			return Object.keys(args).every(key => key === 'asset' || key === 'confirm')
				&& (args.confirm === undefined || typeof args.confirm === 'boolean') && verifiedAsset(projectPath, args.asset)
				? ['--asset', args.asset, '--confirm', 'true'] : null;
		case 'gameobject.set_selection':
		case 'gameobject.get_selection':
		case 'authoring.get_root':
		case 'editor.status':
			return Object.keys(args).length === 0 ? [] : null;
		default: return null;
	}
}

import { matchImemCommandText } from '../protocol/imem-command.js';
import type {
  AccessContext,
  GetUserProfileResult,
  IMemoryAdminAPI,
  IMemoryCoreEngine,
  Scope,
  UserProfileSubCategory,
} from '../types.js';
import {
  renderCommandReply,
  type CommandFormat,
  type CommandReplyPayload,
  type PersonaCard,
} from './imem-format.js';
import { COMMAND_HELP_USAGE } from './imem-help.js';

const PROFILE_PAGE_SIZE = 5;
const COMMAND_ERROR_REPLY = '无法执行此记忆命令。请检查权限或参数。';

export interface CommandServices {
  readonly admin: IMemoryAdminAPI;
  readonly getMyProfile: (
    ctx: AccessContext,
    options?: { readonly groupId: string },
  ) => Promise<GetUserProfileResult>;
}

export interface RunMemoryCommandResult {
  readonly result: unknown;
  readonly format: CommandFormat;
  readonly invalidatesTurns?: boolean;
}

/** Execute only on an authenticated human governance command event, never a tool call. */
export async function runMemoryCommand(
  services: CommandServices | IMemoryAdminAPI,
  ctx: AccessContext,
  command: string,
): Promise<RunMemoryCommandResult> {
  const admin: IMemoryAdminAPI = 'admin' in services ? services.admin : services;
  const getMyProfile = 'getMyProfile' in services ? services.getMyProfile : undefined;
  const [verb, rest = ''] = command.trim().split(/\s+(.*)/s, 2);
  switch (verb) {
    case 'me': {
      if (!getMyProfile) throw new Error('Profile reader unavailable');
      const target = rest === '' ? undefined : /^(\d{1,32})$/.exec(rest)?.[1];
      if (rest !== '' && target === undefined) break;
      // One group's profile is a cross-scene read: DMs only, and the reply itself is public in groups.
      if (target !== undefined && ctx.messageType !== 'private') break;
      const { profiles, groupScopes } = await getMyProfile(
        ctx,
        target === undefined ? undefined : { groupId: target },
      );
      const self = profiles[0] ?? {
        userId: ctx.requesterId,
        name: ctx.requesterId,
        identity: [],
        personalFacts: [],
        preferences: [],
        relations: [],
      };
      const matched =
        target === undefined ? undefined : groupScopes?.find(scope => scope.groupId === target);
      const scopeLabel =
        target === undefined ? undefined : matched?.name ? `${matched.name}(${target})` : target;
      return {
        result: {
          profile: self,
          ...(groupScopes && { groupScopes }),
          ...(scopeLabel && { scopeLabel }),
        } satisfies PersonaCard,
        format: 'card',
      };
    }
    case 'source':
      if (rest && !/\s/.test(rest)) {
        return {
          result: await admin.inspectMemorySource(ctx, rest, { includeRaw: true }),
          format: 'json',
        };
      }
      break;
    case 'forget':
      if (rest) {
        return {
          result: await admin.forgetMemoriesByKeyword(ctx, { keyword: rest }),
          format: 'json',
          invalidatesTurns: true,
        };
      }
      break;
    case 'pause':
      if (rest === '' || rest === 'on' || rest === 'off') {
        const paused = rest !== 'off';
        await admin.setUserOptOut(ctx, paused);
        return { result: { paused }, format: 'json', invalidatesTurns: paused };
      }
      break;
    case 'profile': {
      const list = /^(?:list(?:\s+([1-9]\d*))?)?$/.exec(rest);
      if (list) {
        const page = Number(list[1] ?? 1);
        const result = await admin.listMyProfiles(ctx, {
          offset: (page - 1) * PROFILE_PAGE_SIZE,
          limit: PROFILE_PAGE_SIZE,
        });
        return {
          result: { page, ...result, ...(result.hasMore && { nextPage: page + 1 }) },
          format: 'list',
        };
      }
      const add = /^add\s+(?:group\s+(\S+)\s+)?(identity|personal_fact|preference)\s+([\s\S]+)$/.exec(
        rest,
      );
      if (add?.[2] && add[3]) {
        return {
          result: await admin.addManualProfile(ctx, {
            subCategory: add[2] as UserProfileSubCategory,
            content: add[3],
            ...(add[1] && { groupId: add[1] }),
          }),
          format: 'json',
        };
      }
      const edit = /^edit\s+(\S+)\s+([\s\S]+)$/.exec(rest);
      if (edit?.[1] && edit[2]) {
        const result = await admin.updateManualProfile(ctx, edit[1], edit[2]);
        return { result, format: 'json', invalidatesTurns: result.updated };
      }
      const remove = /^remove\s+(\S+)$/.exec(rest);
      if (remove?.[1]) {
        const result = await admin.removeProfile(ctx, remove[1]);
        return { result, format: 'json', invalidatesTurns: result.removed };
      }
      return { result: { usage: COMMAND_HELP_USAGE }, format: 'json' };
    }
    case 'sync': {
      if (rest === '' || rest === 'list') {
        return { result: await admin.listGroupDmSync(ctx), format: 'json' };
      }
      const toggle = /^(\S+)\s+(on|off)$/.exec(rest);
      if (toggle?.[1] && toggle[2]) {
        const enabled = toggle[2] === 'on';
        await admin.setGroupDmSync(ctx, { groupId: toggle[1], enabled });
        return { result: { groupId: toggle[1], enabled }, format: 'json', invalidatesTurns: !enabled };
      }
      return { result: { usage: COMMAND_HELP_USAGE }, format: 'json' };
    }
    case 'grant': {
      if (rest === '' || rest === 'list') {
        return { result: await admin.listScopeGrants(ctx), format: 'json' };
      }
      const addDm = /^add\s+dm\s+(\*|identity|personal_fact|preference)\s+(\S+)$/.exec(rest);
      if (addDm?.[1] && addDm[2]) {
        return {
          result: await admin.addScopeGrant(ctx, {
            sourceScopeType: 'dm',
            subCategory: addDm[1] as '*' | UserProfileSubCategory,
            targetGroupId: addDm[2],
          }),
          format: 'json',
        };
      }
      const addGrp = /^add\s+group\s+(\S+)\s+(\*|identity|personal_fact|preference)\s+(\S+)$/.exec(
        rest,
      );
      if (addGrp?.[1] && addGrp[2] && addGrp[3]) {
        return {
          result: await admin.addScopeGrant(ctx, {
            sourceScopeType: 'group_member',
            sourceGroupId: addGrp[1],
            subCategory: addGrp[2] as '*' | UserProfileSubCategory,
            targetGroupId: addGrp[3],
          }),
          format: 'json',
        };
      }
      const remove = /^remove\s+(\S+)$/.exec(rest);
      if (remove?.[1]) {
        const result = await admin.removeScopeGrant(ctx, remove[1]);
        return { result, format: 'json', invalidatesTurns: result.removed };
      }
      return { result: { usage: COMMAND_HELP_USAGE }, format: 'json' };
    }
    case 'exclude': {
      const m = /^(\S+)\s+(\S+)$/.exec(rest);
      if (m?.[1] && m[2]) {
        const result = await admin.excludeSemantic(ctx, { semanticId: m[1], targetGroupId: m[2] });
        return { result, format: 'json', invalidatesTurns: result.updated };
      }
      return { result: { usage: COMMAND_HELP_USAGE }, format: 'json' };
    }
    case 'unexclude': {
      const m = /^(\S+)\s+(\S+)$/.exec(rest);
      if (m?.[1] && m[2]) {
        const result = await admin.removeSemanticExclusion(ctx, {
          semanticId: m[1],
          targetGroupId: m[2],
        });
        return { result, format: 'json' };
      }
      return { result: { usage: COMMAND_HELP_USAGE }, format: 'json' };
    }
  }
  return { result: { usage: COMMAND_HELP_USAGE }, format: 'json' };
}

export interface ExecuteImemCommandInput {
  readonly engine: IMemoryCoreEngine;
  readonly accessContext: AccessContext;
  readonly chatType: Scope;
  readonly rawText: string;
  readonly isMentioned: boolean;
  /** Optional pre-matched command payload so callers can guard lazy engine wake without matching twice. */
  readonly matched?: { readonly argsText: string };
}

export type ExecuteImemCommandResult =
  | {
      readonly handled: false;
      readonly invalidatesTurns: false;
    }
  | {
      readonly handled: true;
      readonly invalidatesTurns: boolean;
      readonly reply: CommandReplyPayload;
    };

/**
 * Recognizes and executes `/imem` governance commands using the same matcher as WS inbound filtering.
 * Purely returns a structured reply payload; never sends outbound chat messages.
 */
export async function executeImemCommand(
  input: ExecuteImemCommandInput,
): Promise<ExecuteImemCommandResult> {
  const matched =
    input.matched ??
    matchImemCommandText({
      rawText: input.rawText,
      chatType: input.chatType,
      isMentioned: input.isMentioned,
    });
  if (!matched) {
    return { handled: false, invalidatesTurns: false };
  }

  try {
    const executed = await runMemoryCommand(
      {
        admin: input.engine.admin,
        getMyProfile: (ctx, options) =>
          input.engine.getUserProfile(ctx, {
            ...(ctx.messageType === 'group'
              ? { userIds: [ctx.requesterId] }
              : options
                ? { scopes: { groupId: options.groupId } }
                : {}),
          }),
      },
      input.accessContext,
      matched.argsText,
    );
    return {
      handled: true,
      invalidatesTurns: Boolean(executed.invalidatesTurns),
      reply: renderCommandReply(executed),
    };
  } catch {
    return {
      handled: true,
      invalidatesTurns: false,
      reply: { type: 'text', text: COMMAND_ERROR_REPLY },
    };
  }
}

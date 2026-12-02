import {
  BaseHandlerGroup,
  envelopeToolEntries,
  type HandlerContext,
} from '@mcp-abap-adt/lib/handlers';

const envelopeNames = new Set(
  envelopeToolEntries().map((entry) => entry.toolDefinition.name),
);

export function isReadEnvelopeCall(name: string, args: object): boolean {
  return envelopeNames.has(name) || Object.hasOwn(args, 'envelope_handle');
}

/** Core read envelope companions. */
export function additionalReadEntries() {
  return envelopeToolEntries();
}

export class AdditionalReadHandlersGroup extends BaseHandlerGroup {
  protected groupName = 'AdditionalReadHandlers';
  constructor(context: HandlerContext) {
    super(context);
  }
  getHandlers() {
    return additionalReadEntries();
  }
}

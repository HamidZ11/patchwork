import ts from 'typescript';
import type { ExtractedFile } from '../../analysis/archive.js';
import {
  buildProgramForFile,
  isDeclaredOnStubInterface,
} from '../../analysis/impact/predicates/engine.js';
import type { PostconditionCheck, RemediationRecipe } from '../types.js';

const OLD_INTERFACE = 'StripeInvoice';
const NEW_INTERFACE = 'StripeInvoiceSubscriptionDetails';
const PROPERTY_NAME = 'subscription';

const ASSIGNMENT_OPERATORS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.EqualsToken,
  ts.SyntaxKind.PlusEqualsToken,
  ts.SyntaxKind.MinusEqualsToken,
  ts.SyntaxKind.AsteriskEqualsToken,
  ts.SyntaxKind.AsteriskAsteriskEqualsToken,
  ts.SyntaxKind.SlashEqualsToken,
  ts.SyntaxKind.PercentEqualsToken,
  ts.SyntaxKind.LessThanLessThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.GreaterThanGreaterThanGreaterThanEqualsToken,
  ts.SyntaxKind.AmpersandEqualsToken,
  ts.SyntaxKind.BarEqualsToken,
  ts.SyntaxKind.CaretEqualsToken,
  ts.SyntaxKind.AmpersandAmpersandEqualsToken,
  ts.SyntaxKind.BarBarEqualsToken,
  ts.SyntaxKind.QuestionQuestionEqualsToken,
]);

/**
 * Wrapper node kinds our node may sit inside on the way to a write target:
 * destructuring patterns, and type-only wrappers, which vanish at runtime
 * and so change nothing about what is written. Any other parent kind is a
 * definitive read position.
 */
const WRAPPER_KINDS = new Set<ts.SyntaxKind>([
  ts.SyntaxKind.ParenthesizedExpression,
  ts.SyntaxKind.ArrayLiteralExpression,
  ts.SyntaxKind.ObjectLiteralExpression,
  ts.SyntaxKind.PropertyAssignment,
  ts.SyntaxKind.SpreadElement,
  ts.SyntaxKind.SpreadAssignment,
  ts.SyntaxKind.AsExpression,
  ts.SyntaxKind.TypeAssertionExpression,
  ts.SyntaxKind.NonNullExpression,
  ts.SyntaxKind.SatisfiesExpression,
]);

/**
 * Is `node` in a write position: the (possibly destructured) target of an
 * assignment/compound assignment, or the operand of ++/-- or `delete`?
 * Walks up through WRAPPER_KINDS only -- reaching any other node
 * kind means we've hit a genuine read position and can stop. Covers
 * direct assignment, compound assignment, update expressions, and
 * destructuring-to-member-expression (`[invoice.subscription] = arr`) in
 * one unified check, since the pattern being destructured is itself the
 * `.left` of the assignment our node is nested inside.
 */
function isWritePosition(node: ts.Node): boolean {
  let current: ts.Node = node;
  let parent: ts.Node | undefined = current.parent;

  while (parent) {
    if (ts.isBinaryExpression(parent) && ASSIGNMENT_OPERATORS.has(parent.operatorToken.kind)) {
      return parent.left === current;
    }
    if (
      (ts.isPrefixUnaryExpression(parent) || ts.isPostfixUnaryExpression(parent)) &&
      (parent.operator === ts.SyntaxKind.PlusPlusToken ||
        parent.operator === ts.SyntaxKind.MinusMinusToken)
    ) {
      return parent.operand === current;
    }
    if (ts.isDeleteExpression(parent)) return true;
    if (
      (ts.isForOfStatement(parent) || ts.isForInStatement(parent)) &&
      parent.initializer === current
    ) {
      return true;
    }
    if (!WRAPPER_KINDS.has(parent.kind)) return false;

    current = parent;
    parent = parent.parent;
  }
  return false;
}

/** A direct `X.subscription` read or write, or a `const { subscription } = X` destructure. */
interface OldUsage {
  node: ts.PropertyAccessExpression | ts.BindingElement;
  line: number;
}

/**
 * Every use of the removed field in the file, in both shapes
 * member-access.ts reports as a finding, so findings and usages can be
 * compared one to one. Destructures are found only to be refused.
 */
function findOldUsages(sourceFile: ts.SourceFile, checker: ts.TypeChecker): OldUsage[] {
  const usages: OldUsage[] = [];

  function add(node: OldUsage['node'], symbol: ts.Symbol | undefined): void {
    if (!symbol || !isDeclaredOnStubInterface(symbol, OLD_INTERFACE)) return;
    const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1;
    usages.push({ node, line });
  }

  function visit(node: ts.Node): void {
    if (ts.isPropertyAccessExpression(node) && node.name.text === PROPERTY_NAME) {
      add(node, checker.getSymbolAtLocation(node));
    } else if (
      ts.isBindingElement(node) &&
      !ts.isArrayBindingPattern(node.parent) &&
      ts.isIdentifier(node.propertyName ?? node.name) &&
      (node.propertyName ?? node.name).getText() === PROPERTY_NAME &&
      ts.isVariableDeclaration(node.parent.parent) &&
      node.parent.parent.initializer
    ) {
      const sourceType = checker.getTypeAtLocation(node.parent.parent.initializer);
      add(node, checker.getPropertyOfType(sourceType, PROPERTY_NAME));
    }
    ts.forEachChild(node, visit);
  }

  visit(sourceFile);
  return usages;
}

/**
 * Would a replacement starting with `(` join the statement above it? With
 * no semicolon in between, `const a = b` followed by `(x) && y` is read as
 * the call `b(x)`: valid syntax, different program.
 */
function wouldJoinPreviousStatement(node: ts.Node, sourceFile: ts.SourceFile): boolean {
  const statement = ts.findAncestor(node, ts.isStatement);
  if (!statement || statement.getStart(sourceFile) !== node.getStart(sourceFile)) return false;

  const siblings: ts.Node[] = [];
  ts.forEachChild(statement.parent, (child) => {
    siblings.push(child);
  });
  const previous = siblings[siblings.indexOf(statement) - 1];
  return (
    previous !== undefined &&
    ts.isStatement(previous) &&
    !previous.getText(sourceFile).endsWith(';')
  );
}

function countNewPatternMatches(sourceFile: ts.SourceFile, checker: ts.TypeChecker): number {
  let count = 0;
  function visit(node: ts.Node): void {
    if (ts.isPropertyAccessExpression(node) && node.name.text === PROPERTY_NAME) {
      const symbol = checker.getSymbolAtLocation(node);
      if (symbol && isDeclaredOnStubInterface(symbol, NEW_INTERFACE)) count += 1;
    }
    ts.forEachChild(node, visit);
  }
  visit(sourceFile);
  return count;
}

/**
 * Rule B: `X.subscription` (StripeInvoice.subscription, removed at SDK
 * v18.0.0) -> `(X.parent?.subscription_details?.subscription ?? null)`.
 * Verified against the real stripe-node type declarations at both SDK
 * boundary tags (not just the changelog prose): old field
 * `string | Stripe.Subscription | null`; new
 * `Parent.SubscriptionDetails.subscription` is `string | Stripe.Subscription`
 * (not itself nullable), reachable only when `parent` and
 * `subscription_details` are both non-null. So `?? null` produces the
 * exact same observable value as the old field in every case: the same
 * underlying value when subscription-generated, `null` (not `undefined`)
 * otherwise -- restoring old-field null semantics for strict equality,
 * Object.is, serialization, switch/case, and every other value-comparison
 * context, not merely truthiness.
 *
 * Deliberately UNSUPPORTED (refused, not best-effort): an originally
 * optional access `X?.subscription`, or one inside a chain that starts
 * further left (`holder?.X.subscription`). If X itself is null/undefined,
 * `X?.subscription` short-circuits to `undefined`, but
 * `(X?.parent?.subscription_details?.subscription ?? null)` would
 * evaluate to `null` -- changing the *receiver's* existing optional-chain
 * semantics, not just the removed field's. See the module's own test
 * suite for the regression case this rules out.
 *
 * Also refused, for the whole file: findings and usages that do not match
 * one to one. A finding carries a line and no column, so anything else
 * would mean guessing which code it is about, or editing it twice.
 *
 * v2: refuses the mismatches above, optional chains that start further left,
 * `delete`, writes behind a type assertion, and a rewrite that would join the
 * statement above; the "parses" check reads real syntax errors.
 */
export const STRIPE_INVOICE_SUBSCRIPTION_TO_PARENT_RECIPE: RemediationRecipe = {
  predicateKind: 'stripe_invoice_subscription_property',
  transformationKind: 'stripe_invoice_subscription_to_parent',
  transformationVersion: 'v2',

  transformFile(fileText, findingsInFile, tsconfigFiles: ExtractedFile[] = []) {
    const file: ExtractedFile = { path: '/patchwork/target.ts', content: fileText };
    const built = buildProgramForFile(file, tsconfigFiles);
    if (!built) return { kind: 'refused', reason: 'source file could not be parsed' };
    const { sourceFile, program } = built;
    const checker = program.getTypeChecker();

    const usages = findOldUsages(sourceFile, checker);
    const matched = new Set<OldUsage>();
    const edits: { start: number; end: number; replacement: string }[] = [];

    for (const finding of findingsInFile) {
      const [usage, ...others] = usages.filter((candidate) => candidate.line === finding.line);
      if (!usage) {
        return {
          kind: 'refused',
          reason: `no matching Invoice.subscription access found at ${finding.sourceFile}:${finding.line} (stale finding -- source no longer matches the analysed snapshot)`,
        };
      }
      if (others.length > 0) {
        return {
          kind: 'refused',
          reason: `ambiguous: multiple candidate accesses at ${finding.sourceFile}:${finding.line}`,
        };
      }
      if (matched.has(usage)) {
        return {
          kind: 'refused',
          reason: `${finding.sourceFile}:${finding.line} has more findings than Invoice.subscription accesses -- they must match one to one`,
        };
      }
      matched.add(usage);

      const { node } = usage;
      if (ts.isBindingElement(node)) {
        return {
          kind: 'refused',
          reason: `${finding.sourceFile}:${finding.line} destructures the property (const { subscription } = invoice) -- only a direct X.subscription property-access read is supported, not destructuring`,
        };
      }

      if (ts.isOptionalChain(node)) {
        return {
          kind: 'refused',
          reason: `${finding.sourceFile}:${finding.line} uses optional chaining (X?.subscription, or a ?. further left) on the receiver -- unsupported, see recipe notes`,
        };
      }
      if (isWritePosition(node)) {
        return {
          kind: 'refused',
          reason: `${finding.sourceFile}:${finding.line} is a write target (assignment, compound assignment, update expression, delete, or destructuring target), not a read`,
        };
      }
      if (wouldJoinPreviousStatement(node, sourceFile)) {
        return {
          kind: 'refused',
          reason: `${finding.sourceFile}:${finding.line} starts a statement and the one above it has no semicolon -- the rewrite would turn the two into one call`,
        };
      }

      const receiverText = node.expression.getText(sourceFile);
      const replacement = `(${receiverText}.parent?.subscription_details?.subscription ?? null)`;
      edits.push({ start: node.getStart(sourceFile), end: node.getEnd(), replacement });
    }

    const [uncovered] = usages.filter((usage) => !matched.has(usage));
    if (uncovered) {
      return {
        kind: 'refused',
        reason: `line ${uncovered.line} uses Invoice.subscription but no finding covers it -- findings and accesses must match one to one`,
      };
    }

    edits.sort((a, b) => b.start - a.start);
    if (edits.some((edit, index) => index > 0 && edit.end > edits[index - 1]!.start)) {
      return {
        kind: 'refused',
        reason:
          'one Invoice.subscription access is inside another -- their edits would overlap, so neither can be applied safely',
      };
    }
    let newText = fileText;
    for (const edit of edits) {
      newText = newText.slice(0, edit.start) + edit.replacement + newText.slice(edit.end);
    }
    return { kind: 'transformed', newText };
  },

  checkPostconditions(before, after, filePath, tsconfigFiles: ExtractedFile[] = []) {
    const checks: PostconditionCheck[] = [];

    // Under its real path, so a .tsx file is read as JSX and a .js file as
    // JavaScript, exactly as the analysis reads them.
    const beforeBuilt = buildProgramForFile({ path: filePath, content: before }, tsconfigFiles);
    const afterBuilt = buildProgramForFile({ path: filePath, content: after }, tsconfigFiles);

    const [syntaxError] = afterBuilt
      ? afterBuilt.program.getSyntacticDiagnostics(afterBuilt.sourceFile)
      : [];
    if (!afterBuilt || syntaxError) {
      const detail =
        afterBuilt && syntaxError
          ? `${filePath}:${afterBuilt.sourceFile.getLineAndCharacterOfPosition(syntaxError.start).line + 1}: ${ts.flattenDiagnosticMessageText(syntaxError.messageText, ' ')}`
          : `${filePath}: could not parse rewritten source`;
      return [{ name: 'rewritten source parses', passed: false, detail }];
    }
    checks.push({ name: 'rewritten source parses', passed: true, detail: filePath });

    const afterChecker = afterBuilt.program.getTypeChecker();
    const oldRemaining = findOldUsages(afterBuilt.sourceFile, afterChecker).length;
    checks.push({
      name: 'old affected pattern absent',
      passed: oldRemaining === 0,
      detail: `${filePath}: ${oldRemaining} remaining Invoice.subscription access(es)`,
    });

    const expectedNew = beforeBuilt
      ? findOldUsages(beforeBuilt.sourceFile, beforeBuilt.program.getTypeChecker()).length
      : 0;
    const newPresent = countNewPatternMatches(afterBuilt.sourceFile, afterChecker);
    checks.push({
      name: 'replacement pattern present',
      passed: newPresent >= expectedNew && newPresent > 0,
      detail: `${filePath}: ${newPresent} parent.subscription_details.subscription access(es) found (expected >= ${expectedNew})`,
    });

    return checks;
  },
};

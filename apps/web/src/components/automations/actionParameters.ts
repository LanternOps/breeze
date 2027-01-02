import type { TFunction } from 'i18next';
import { isBoundParameter, runtimeParameters, type ScriptParameter } from '../scripts/ScriptFormSchema';
import { validateParameters } from '../scripts/ScriptParametersForm';

type Values = Record<string, unknown>;

const hasDefault = (parameter: ScriptParameter) => Boolean(parameter.defaultValue?.trim());

/** A checkbox always shows an answer, so one that nobody touched shows the one of its default. */
export function shownParameters(parameters: readonly ScriptParameter[], values: Values): Values {
  const shown = { ...values };
  for (const parameter of runtimeParameters(parameters)) {
    if (parameter.type === 'boolean' && shown[parameter.name] === undefined) shown[parameter.name] = parameter.defaultValue === 'true';
  }
  return shown;
}

/**
 * What keeps the script of an action from running, or null. A run takes the
 * default of a parameter that got no value, so only one without a default is
 * asked for.
 */
export function parameterProblem(parameters: readonly ScriptParameter[], values: Values, t: TFunction<'scripts'>): string | null {
  const asked = parameters.filter((parameter) => (
    !isBoundParameter(parameter) && !(hasDefault(parameter) && (values[parameter.name] === undefined || values[parameter.name] === ''))
  ));
  return validateParameters(asked, shownParameters(asked, values), t);
}

/** An unticked box that must be answered is the answer "no": without it the server calls the parameter missing. */
export function withCheckboxAnswers(parameters: readonly ScriptParameter[], values: Values | undefined): Values | undefined {
  const open = runtimeParameters(parameters).filter((parameter) => (
    parameter.type === 'boolean' && parameter.required && !hasDefault(parameter) && values?.[parameter.name] === undefined
  ));
  return open.length === 0 ? values : { ...values, ...Object.fromEntries(open.map((parameter) => [parameter.name, false])) };
}

type ScriptWithParameters = { id: string; parameters?: ScriptParameter[] | null };
const asked = (action: Values, scripts: readonly ScriptWithParameters[]) =>
  (action.type === 'run_script' ? scripts.find((script) => script.id === action.scriptId)?.parameters : undefined) ?? [];

/** Per row of an action list, what keeps its script from running. */
export function actionParameterProblems(actions: readonly Values[], scripts: readonly ScriptWithParameters[], t: TFunction<'scripts'>): Map<number, string> {
  return new Map(actions.flatMap((action, i) => {
    const parameters = asked(action, scripts);
    const problem = parameters.length > 0 ? parameterProblem(parameters, (action.parameters as Values | undefined) ?? {}, t) : null;
    return problem ? [[i, problem] as const] : [];
  }));
}

/** The actions as they are saved: with the answer of each required box that nobody ticked. */
export function withActionAnswers<T extends object>(actions: readonly T[], scripts: readonly ScriptWithParameters[]): T[] {
  return actions.map((action) => {
    const parameters = asked(action as Values, scripts);
    return parameters.length > 0 ? { ...action, parameters: withCheckboxAnswers(parameters, (action as Values).parameters as Values | undefined) } : action;
  });
}

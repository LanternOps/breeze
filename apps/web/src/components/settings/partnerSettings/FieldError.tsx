/** Why a field stops Save, under the field. The input names it in `aria-describedby`. */
export default function FieldError({ id, children }: { id: string; children: string }) {
  return <p id={id} data-testid={id} className="text-xs text-destructive">{children}</p>;
}

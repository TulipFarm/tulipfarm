import { createContext, useContext, type ReactNode } from 'react';

const TemplateCodegenContext = createContext(false);

export function TemplateCodegenProvider({ children }: { children: ReactNode }) {
  return <TemplateCodegenContext.Provider value={true}>{children}</TemplateCodegenContext.Provider>;
}

export function TemplateIf({ flag, when, children }: { flag: string; when: boolean; children: ReactNode }) {
  const codegen = useContext(TemplateCodegenContext);
  if (codegen) {
    return (
      <>
        {`@@TF_IF:${flag}@@`}
        {children}
        {`@@TF_ENDIF:${flag}@@`}
      </>
    );
  }
  return when ? <>{children}</> : null;
}

export function TemplateIfElse({
  flag,
  when,
  then,
  otherwise,
}: {
  flag: string;
  when: boolean;
  then: ReactNode;
  otherwise: ReactNode;
}) {
  const codegen = useContext(TemplateCodegenContext);
  if (codegen) {
    return (
      <>
        {`@@TF_IF:${flag}@@`}
        {then}
        {`@@TF_ENDIF:${flag}@@`}
        {`@@TF_UNLESS:${flag}@@`}
        {otherwise}
        {`@@TF_ENDUNLESS:${flag}@@`}
      </>
    );
  }
  return <>{when ? then : otherwise}</>;
}

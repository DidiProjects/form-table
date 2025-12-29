import React, { createContext, useContext, useCallback, useRef } from 'react';
import * as yup from 'yup';
import { FieldState, FormsState, Column, FormSchemas, SchemaFactory, FormSubmitHandlers } from '../types';

type Listener = () => void;

interface NavigationState {
  activeField: string | null;
  fields: string[];
  visitedFields: Set<string>;
}

interface FormTableStore {
  instanceId: string;
  getState: () => FormsState;
  getNavigation: () => NavigationState;
  getInitialData: () => Record<string, Record<string, any>>;
  setValue: (formId: string, field: string, value: any) => void;
  setActiveField: (field: string | null) => void;
  markFieldVisited: (formId: string, field: string) => void;
  hasVisitedAllFields: (formId: string) => boolean;
  willCompleteAllFields: (formId: string, field: string) => boolean;
  validateFieldSync: (formId: string, field: string) => Promise<boolean>;
  nextField: () => Promise<void>;
  previousField: () => Promise<void>;
  submit: () => Promise<boolean>;
  reset: (formId?: string) => void;
  subscribe: (listener: Listener) => () => void;
  subscribeNavigation: (listener: Listener) => () => void;
}

interface FormTableProviderProps {
  children: React.ReactNode;
  columns: Column[];
  initialData: Record<string, Record<string, any>>;
  schemas: FormSchemas | SchemaFactory;
  onSubmit?: FormSubmitHandlers;
  debounceMs?: number;
}

const FormTableContext = createContext<FormTableStore | null>(null);

const useIsomorphicLayoutEffect =
  typeof window !== 'undefined' ? React.useLayoutEffect : React.useEffect;

function useSyncExternalStoreShim<T>(
  subscribe: (listener: () => void) => () => void,
  getSnapshot: () => T
): T {
  const [state, setState] = React.useState(getSnapshot);
  const stateRef = React.useRef(state);
  const subscribeRef = React.useRef(getSnapshot);

  useIsomorphicLayoutEffect(() => {
    const handleStoreChange = () => {
      const nextState = subscribeRef.current();
      if (!Object.is(stateRef.current, nextState)) {
        stateRef.current = nextState;
        setState(nextState);
      }
    };

    handleStoreChange();
    return subscribe(handleStoreChange);
  }, [subscribe]);

  return state;
}

export const FormTableProvider: React.FC<FormTableProviderProps> = ({
  children,
  columns,
  initialData,
  schemas: schemasProp,
  onSubmit = {},
  debounceMs = 500
}) => {
  const storeRef = useRef<FormTableStore | null>(null);
  const instanceIdRef = useRef<string>(Math.random().toString(36).substring(2, 9));

  const schemas: FormSchemas = typeof schemasProp === 'function' ? schemasProp(yup) : schemasProp;

  if (!storeRef.current) {
    let state: FormsState = {};
    let currentInitialData = { ...initialData };

    Object.entries(currentInitialData).forEach(([formId, formData]) => {
      state[formId] = {};
      Object.entries(formData).forEach(([field, value]) => {
        state[formId][field] = { value, error: undefined };
      });
    });

    const navigationFields = columns.map(col => `${col.formId}.${col.field}`);

    let navigation: NavigationState = {
      activeField: null,
      fields: navigationFields,
      visitedFields: new Set<string>()
    };

    const listeners = new Set<Listener>();
    const navigationListeners = new Set<Listener>();
    const debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();

    const getState = () => state;
    const getNavigation = () => navigation;
    const getInitialData = () => currentInitialData;

    const subscribe = (listener: Listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };

    const subscribeNavigation = (listener: Listener) => {
      navigationListeners.add(listener);
      return () => navigationListeners.delete(listener);
    };

    const notify = () => {
      Array.from(listeners).forEach((listener) => listener());
    };

    const notifyNavigation = () => {
      Array.from(navigationListeners).forEach((listener) => listener());
    };

    const parseFieldPath = (fieldPath: string): { formId: string; field: string } => {
      const [formId, field] = fieldPath.split('.');
      return { formId, field };
    };

    const validateField = async (formId: string, field: string, value: any): Promise<string | undefined> => {
      const schema = schemas[formId];
      if (!schema) return 'Form not found';

      try {
        const currentValues: Record<string, any> = {};
        Object.entries(state[formId] || {}).forEach(([key, fieldState]) => {
          currentValues[key] = fieldState.value;
        });
        await schema.validateAt(field, { ...currentValues, [field]: value });
        return undefined;
      } catch (err) {
        if (err instanceof yup.ValidationError) {
          return err.message;
        }
        return 'Validation error';
      }
    };

    const setValue = (formId: string, field: string, value: any) => {
      const timerKey = `${formId}.${field}`;

      state = {
        ...state,
        [formId]: {
          ...state[formId],
          [field]: { ...state[formId]?.[field], value }
        }
      };
      notify();

      const existingTimer = debounceTimers.get(timerKey);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }

      const timer = setTimeout(() => {
        debounceTimers.delete(timerKey);
        validateField(formId, field, value).then(error => {
          if (state[formId]?.[field]?.value === value) {
            state = {
              ...state,
              [formId]: {
                ...state[formId],
                [field]: { ...state[formId]?.[field], error }
              }
            };
            notify();
          }
        });
      }, debounceMs);

      debounceTimers.set(timerKey, timer);
    };

    const setActiveField = (field: string | null) => {
      navigation = { ...navigation, activeField: field };
      notifyNavigation();
    };

    const markFieldVisited = (formId: string, field: string) => {
      const fieldPath = `${formId}.${field}`;
      if (!navigation.visitedFields.has(fieldPath)) {
        const newVisited = new Set(navigation.visitedFields);
        newVisited.add(fieldPath);
        navigation = { ...navigation, visitedFields: newVisited };
        notifyNavigation();
      }
    };

    const hasVisitedAllFields = (formId: string): boolean => {
      const formFields = navigation.fields.filter(f => f.startsWith(`${formId}.`));
      return formFields.every(f => navigation.visitedFields.has(f));
    };

    const willCompleteAllFields = (formId: string, field: string): boolean => {
      const fieldPath = `${formId}.${field}`;
      const formFields = navigation.fields.filter(f => f.startsWith(`${formId}.`));
      return formFields.every(f => f === fieldPath || navigation.visitedFields.has(f));
    };

    const validateFieldSync = async (formId: string, field: string): Promise<boolean> => {
      const timerKey = `${formId}.${field}`;
      const existingTimer = debounceTimers.get(timerKey);
      if (existingTimer) {
        clearTimeout(existingTimer);
        debounceTimers.delete(timerKey);
      }

      const value = state[formId]?.[field]?.value;
      const error = await validateField(formId, field, value);

      state = {
        ...state,
        [formId]: {
          ...state[formId],
          [field]: { ...state[formId]?.[field], error }
        }
      };
      notify();

      return !error;
    };

    const nextField = async () => {
      const { activeField, fields } = navigation;
      if (fields.length === 0) return;

      if (activeField) {
        const { formId, field } = parseFieldPath(activeField);
        const isValid = await validateFieldSync(formId, field);
        if (!isValid) return;

        const formFields = fields.filter(f => f.startsWith(`${formId}.`));
        const currentIndex = formFields.indexOf(activeField);
        const nextIndex = (currentIndex + 1) % formFields.length;
        setActiveField(formFields[nextIndex]);
      } else {
        setActiveField(fields[0]);
      }
    };

    const previousField = async () => {
      const { activeField, fields } = navigation;
      if (fields.length === 0) return;

      if (activeField) {
        const { formId, field } = parseFieldPath(activeField);
        const isValid = await validateFieldSync(formId, field);
        if (!isValid) return;

        const formFields = fields.filter(f => f.startsWith(`${formId}.`));
        const currentIndex = formFields.indexOf(activeField);
        const prevIndex = (currentIndex - 1 + formFields.length) % formFields.length;
        setActiveField(formFields[prevIndex]);
      } else {
        setActiveField(fields[0]);
      }
    };

    const submit = async (): Promise<boolean> => {
      const { activeField, fields } = navigation;
      if (!activeField) return false;

      const { formId } = parseFieldPath(activeField);
      const formFields = fields.filter(f => f.startsWith(`${formId}.`));

      const validateAllFields = async (): Promise<boolean> => {
        const results = await formFields.reduce(async (accPromise, fieldPath) => {
          const acc = await accPromise;
          if (!acc.isValid) return acc;

          const { formId: fId, field } = parseFieldPath(fieldPath);
          const isValid = await validateFieldSync(fId, field);
          if (!isValid) {
            return { isValid: false, invalidField: fieldPath };
          }
          return acc;
        }, Promise.resolve({ isValid: true, invalidField: null as string | null }));

        if (!results.isValid && results.invalidField) {
          setActiveField(results.invalidField);
          return false;
        }
        return true;

      };

      const allFieldsValid = await validateAllFields();
      if (!allFieldsValid) return false;

      const submitHandler = onSubmit[formId];
      if (!submitHandler) return false;

      const values: Record<string, any> = {};
      Object.entries(state[formId] || {}).forEach(([fieldName, fieldState]) => {
        values[fieldName] = fieldState.value;
      });

      submitHandler(values);
      updateInitialData(formId, values);
      reset(formId);
      return true;
    };

    const updateInitialData = (formId: string, values: Record<string, any>) => {
      currentInitialData = {
        ...currentInitialData,
        [formId]: { ...values }
      };
    };

    const reset = (targetFormId?: string) => {
      if (targetFormId) {
        Array.from(debounceTimers.entries()).forEach(([key, timer]) => {
          if (key.startsWith(`${targetFormId}.`)) {
            clearTimeout(timer);
            debounceTimers.delete(key);
          }
        });

        const formInitialData = currentInitialData[targetFormId];
        if (formInitialData) {
          state = {
            ...state,
            [targetFormId]: {}
          };
          Object.entries(formInitialData).forEach(([field, value]) => {
            state[targetFormId][field] = { value, error: undefined };
          });
        }

        const newVisited = new Set(navigation.visitedFields);
        navigation.fields
          .filter(f => f.startsWith(`${targetFormId}.`))
          .forEach(f => newVisited.delete(f));

        if (navigation.activeField?.startsWith(`${targetFormId}.`)) {
          navigation = { ...navigation, activeField: null, visitedFields: newVisited };
        } else {
          navigation = { ...navigation, visitedFields: newVisited };
        }
        notify();
        notifyNavigation();
      } else {
        Array.from(debounceTimers.values()).forEach((timer) => clearTimeout(timer));
        debounceTimers.clear();

        state = {};
        Object.entries(currentInitialData).forEach(([formId, formData]) => {
          state[formId] = {};
          Object.entries(formData).forEach(([field, value]) => {
            state[formId][field] = { value, error: undefined };
          });
        });

        navigation = { ...navigation, activeField: null, visitedFields: new Set<string>() };
        notify();
        notifyNavigation();
      }
    };

    storeRef.current = {
      instanceId: instanceIdRef.current,
      getState,
      getNavigation,
      getInitialData,
      setValue,
      setActiveField,
      markFieldVisited,
      hasVisitedAllFields,
      willCompleteAllFields,
      validateFieldSync,
      nextField,
      previousField,
      submit,
      reset,
      subscribe,
      subscribeNavigation
    };
  }

  return (
    <FormTableContext.Provider value={storeRef.current}>
      {children}
    </FormTableContext.Provider>
  );
};

const useStore = (): FormTableStore => {
  const store = useContext(FormTableContext);
  if (!store) {
    throw new Error('useStore must be used within a FormTableProvider');
  }
  return store;
};

export const useFormTable = () => {
  const store = useStore();
  const state = useSyncExternalStoreShim(store.subscribe, store.getState);
  return { state, setValue: store.setValue };
};

export const useSelectorContext = <T,>(selector: (state: FormsState) => T): T => {
  const store = useStore();
  const getSnepshot = useCallback(() => selector(store.getState()), [store, selector]);
  return useSyncExternalStoreShim(
    store.subscribe,
    getSnepshot,
  );
};

export const useNavigation = () => {
  const store = useStore();
  const navigation = useSyncExternalStoreShim(store.subscribeNavigation, store.getNavigation);

  return {
    activeField: navigation.activeField,
    fields: navigation.fields,
    setActiveField: store.setActiveField,
    nextField: store.nextField,
    previousField: store.previousField,
    submit: store.submit,
    reset: store.reset,
    isLastField: navigation.activeField === navigation.fields[navigation.fields.length - 1]
  };
};

export const useField = (formId: string, field: string) => {
  const store = useStore();
  const fieldPath = `${formId}.${field}`;

  const fieldState = useSelectorContext(
    useCallback((state: FormsState): FieldState =>
      state[formId]?.[field] ?? { value: '', error: undefined },
      [formId, field])
  );

  const navigation = useSyncExternalStoreShim(store.subscribeNavigation, store.getNavigation);
  const isActive = navigation.activeField === fieldPath;

  const formFields = navigation.fields.filter(f => f.startsWith(`${formId}.`));
  const isLastField = fieldPath === formFields[formFields.length - 1];
  const willComplete = store.willCompleteAllFields(formId, field);

  const getWillComplete = useCallback(() => {
    return store.willCompleteAllFields(formId, field);
  }, [store, formId, field]);

  const setValue = useCallback((value: any) => {
    store.setValue(formId, field, value);
  }, [store, formId, field]);

  const resetForm = useCallback(() => {
    store.reset(formId);
  }, [store, formId]);

  const markVisited = useCallback(() => {
    store.markFieldVisited(formId, field);
  }, [store, formId, field]);

  return {
    value: fieldState.value,
    error: fieldState.error,
    setValue,
    isActive,
    setActive: () => store.setActiveField(fieldPath),
    nextField: store.nextField,
    previousField: store.previousField,
    submit: store.submit,
    resetForm,
    isLastField,
    willComplete,
    getWillComplete,
    markVisited,
    instanceId: store.instanceId
  };
};

import type { InputHTMLAttributes, TextareaHTMLAttributes, SelectHTMLAttributes, ReactNode } from "react"
import { useId, useState } from "react"
import { formStyles } from "~/utils/tw-styles"
import { formatPhoneNumber } from "~/lib/phone-utils"

interface BaseFieldProps {
  label: string
  error?: string
  required?: boolean
}

interface InputFieldProps extends BaseFieldProps, InputHTMLAttributes<HTMLInputElement> {
  type?: 'text' | 'email' | 'tel' | 'number' | 'date'
}

interface TextareaFieldProps extends BaseFieldProps, TextareaHTMLAttributes<HTMLTextAreaElement> {}

interface SelectFieldProps extends BaseFieldProps, SelectHTMLAttributes<HTMLSelectElement> {
  children: ReactNode
}

export function InputField({ label, error, required, className = '', ...props }: InputFieldProps) {
  const fieldId = useId()
  const id = props.id ?? fieldId

  return (
    <div className="mb-4">
      <label htmlFor={id} className={formStyles.label}>
        {label}
        {required && <span className="text-red-600 dark:text-red-400"> *</span>}
      </label>
      <input
        className={`${formStyles.input} ${error ? 'border-red-500 dark:border-red-500 focus:ring-red-500 focus:border-red-500' : ''} ${className}`}
        {...props}
        id={id}
        required={required}
      />
      {error && <div className={formStyles.error}>{error}</div>}
    </div>
  )
}

export function TextareaField({ label, error, required, className = '', ...props }: TextareaFieldProps) {
  const fieldId = useId()
  const id = props.id ?? fieldId

  return (
    <div className="mb-4">
      <label htmlFor={id} className={formStyles.label}>
        {label}
        {required && <span className="text-red-600 dark:text-red-400"> *</span>}
      </label>
      <textarea
        className={`${formStyles.textarea} min-h-[80px] ${className}`}
        {...props}
        id={id}
        required={required}
      />
      {error && <div className={formStyles.error}>{error}</div>}
    </div>
  )
}

export function SelectField({ label, error, required, className = '', children, ...props }: SelectFieldProps) {
  const fieldId = useId()
  const id = props.id ?? fieldId

  return (
    <div className="mb-4">
      <label htmlFor={id} className={formStyles.label}>
        {label}
        {required && <span className="text-red-600 dark:text-red-400"> *</span>}
      </label>
      <select
        className={`${formStyles.select} ${className}`}
        {...props}
        id={id}
        required={required}
      >
        {children}
      </select>
      {error && <div className={formStyles.error}>{error}</div>}
    </div>
  )
}

interface PhoneInputFieldProps extends Omit<BaseFieldProps, 'type'>, Omit<InputHTMLAttributes<HTMLInputElement>, 'type'> {}

export function PhoneInputField({ label, error, required, className = '', defaultValue, ...props }: PhoneInputFieldProps) {
  const fieldId = useId()
  const id = props.id ?? fieldId
  const [displayValue, setDisplayValue] = useState(() => {
    if (defaultValue && typeof defaultValue === 'string') {
      return formatPhoneNumber(defaultValue);
    }
    return '';
  });

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const formatted = formatPhoneNumber(e.target.value);
    setDisplayValue(formatted);
  };

  return (
    <div className="mb-4">
      <label htmlFor={id} className={formStyles.label}>
        {label}
        {required && <span className="text-red-600 dark:text-red-400"> *</span>}
      </label>
      <input
        type="tel"
        className={`${formStyles.input} ${error ? 'border-red-500 dark:border-red-500 focus:ring-red-500 focus:border-red-500' : ''} ${className}`}
        value={displayValue}
        onChange={handleChange}
        placeholder="+1 (555) 123-4567"
        {...props}
        id={id}
        required={required}
      />
      {error && <div className={formStyles.error}>{error}</div>}
    </div>
  )
}
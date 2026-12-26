import type { ReactNode } from "react"
import { useEffect, useId, useRef } from "react"
import { useBodyScrollLock } from "~/hooks/useBodyScrollLock"
import { modalStyles } from "~/utils/tw-styles"

interface ModalProps {
  isOpen: boolean
  onClose: () => void
  title: string
  children: ReactNode
  fixedHeader?: boolean
  zIndex?: number
  size?: 'sm' | 'md' | 'lg' | 'xl' | '2xl' | 'full'
}

export default function Modal({ isOpen, onClose, title, children, fixedHeader, zIndex = 50, size = 'md' }: ModalProps) {
  const modalRef = useRef<HTMLDivElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  
  useEffect(() => {
    if (isOpen && modalRef.current) {
      modalRef.current.focus()
    }
  }, [isOpen])

  useBodyScrollLock(isOpen)

  useEffect(() => {
    if (!isOpen) return
    
    const handleEscape = (e: KeyboardEvent) => {
      // preventDefault() says who took the key: a dropdown, an inline edit or another dialog.
      // stopPropagation() cannot, because Remix mounts React on `document` too.
      if (e.key === 'Escape' && !e.defaultPrevented) {
        // Only close if this is the topmost modal. With the same z-index the later one is on top.
        const zIndexOf = (overlay: HTMLElement) => parseInt(overlay.style.zIndex || '50')
        const topmostOverlay = Array.from(document.querySelectorAll<HTMLElement>('.modal-overlay'))
          .reduce((topmost, overlay) => zIndexOf(overlay) >= zIndexOf(topmost) ? overlay : topmost);

        if (topmostOverlay === overlayRef.current) {
          e.preventDefault();
          onClose();
        }
      }
    }
    
    const handleClickOutside = (e: MouseEvent) => {
      // Only handle clicks on this modal's overlay
      if (e.target === overlayRef.current) {
        onClose()
      }
    }
    
    document.addEventListener('keydown', handleEscape)
    document.addEventListener('mousedown', handleClickOutside)
    
    return () => {
      document.removeEventListener('keydown', handleEscape)
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [isOpen, onClose])
  
  if (!isOpen) return null

  const sizeClasses = {
    sm: 'max-w-md',
    md: 'max-w-lg',
    lg: 'max-w-2xl',
    xl: 'max-w-4xl',
    '2xl': 'max-w-6xl',
    full: 'w-[95vw] max-w-[1400px]'
  }

  const heightClasses = {
    sm: 'max-h-[80vh]',
    md: 'max-h-[80vh]',
    lg: 'max-h-[80vh]',
    xl: 'max-h-[80vh]',
    '2xl': 'max-h-[85vh]',
    full: 'max-h-[95vh] h-[95vh]'
  }

  // Get base modal styles without max-width for custom sizing
  const baseModalStyles = size === 'full'
    ? 'bg-white dark:bg-gray-800 rounded-lg p-6 w-full mx-2 transition-colors duration-150'
    : modalStyles.content;

  return (
    <div ref={overlayRef} className={`${modalStyles.overlay} modal-overlay`} style={{ zIndex }}>
      <div
        ref={modalRef}
        className={`${baseModalStyles} ${sizeClasses[size]} ${heightClasses[size]} ${size === 'full' || fixedHeader ? 'flex flex-col' : 'overflow-auto'} shadow-lg transition-all duration-300`}
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
      >
        <div className={`${modalStyles.header} ${size === 'full' || fixedHeader ? 'flex-shrink-0' : ''}`}>
          <h2 id={titleId} className={modalStyles.title}>{title}</h2>
          <button
            type="button"
            className={modalStyles.closeButton}
            onClick={onClose}
            aria-label="Close modal"
          >
            ×
          </button>
        </div>
        <div className={size === 'full' || fixedHeader ? 'min-h-0 flex-1 overflow-auto' : ''}>
          {children}
        </div>
      </div>
    </div>
  )
}
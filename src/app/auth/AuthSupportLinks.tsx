import { Icon } from '../../shared/ui/Icon'

/**
 * Circular contact icon buttons (WhatsApp, Email, Call) shown in auth hero panels.
 */
export function AuthSupportLinks() {
  return (
    <div className="flex items-center justify-center gap-3.5 my-4">
      <a
        href="https://wa.me/923172981931"
        target="_blank"
        rel="noopener noreferrer"
        title="WhatsApp Support (+92 317 298 1931)"
        aria-label="Contact on WhatsApp"
        style={{ color: '#16a34a', backgroundColor: '#ffffff' }}
        className="flex h-10 w-10 items-center justify-center rounded-full shadow-md transition-transform hover:scale-110 active:scale-95"
      >
        <svg viewBox="0 0 24 24" className="h-5 w-5" style={{ fill: '#16a34a' }} aria-hidden="true">
          <path d="M12.031 2c-5.516 0-9.969 4.453-9.969 9.969 0 1.766.469 3.484 1.344 5l-1.406 5.156 5.281-1.375c1.469.797 3.109 1.219 4.75 1.219 5.516 0 9.969-4.453 9.969-9.969S17.547 2 12.031 2zm5.813 14.125c-.25.703-1.438 1.344-2 1.422-.531.078-1.203.109-1.938-.125-.453-.141-1.031-.328-1.766-.656-3.094-1.344-5.109-4.469-5.266-4.672-.156-.203-1.25-1.672-1.25-3.188 0-1.516.797-2.266 1.078-2.578.281-.313.609-.391.813-.391.203 0 .406 0 .594.016.188.016.438-.078.688.531.25.609.859 2.094.938 2.25.078.156.125.344.031.547-.094.203-.156.328-.313.516-.156.188-.328.406-.469.547-.156.156-.313.328-.141.641.172.313.781 1.281 1.672 2.078 1.156 1.031 2.125 1.344 2.438 1.5.313.156.484.125.672-.078.188-.203.781-.906.984-1.219.203-.313.406-.266.688-.156.281.109 1.797.844 2.109 1 .313.156.516.234.594.359.078.125.078.734-.172 1.438z" />
        </svg>
      </a>

      <a
        href="mailto:support@vertexiaagency.com"
        title="Email support@vertexiaagency.com"
        aria-label="Send support email"
        style={{ color: '#5E0CF3', backgroundColor: '#ffffff' }}
        className="flex h-10 w-10 items-center justify-center rounded-full shadow-md transition-transform hover:scale-110 active:scale-95"
      >
        <Icon name="mail" size={18} />
      </a>

      <a
        href="tel:+923172981931"
        title="Call +92 317 298 1931"
        aria-label="Call support phone number"
        style={{ color: '#0c1626', backgroundColor: '#ffffff' }}
        className="flex h-10 w-10 items-center justify-center rounded-full shadow-md transition-transform hover:scale-110 active:scale-95"
      >
        <Icon name="phone" size={18} />
      </a>
    </div>
  )
}

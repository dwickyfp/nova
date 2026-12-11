import { Logo } from '@/assets/logo'
import { useSearch } from '@tanstack/react-router'
import { UserAuthForm } from './components/user-auth-form'

/** Frame 00 Sign in: one surface card centred on the canvas. */
export function SignIn2() {
  const { redirect } = useSearch({ from: '/(auth)/sign-in' })
  return (
    <div className='flex h-svh min-h-0 flex-col overflow-hidden bg-background'>
      <main className='flex min-h-0 flex-1 flex-col items-center overflow-y-auto px-4 py-8'>
        <div className='my-auto flex w-full max-w-[380px] flex-col items-center'>
          <section className='flex w-full flex-col gap-4 rounded-[16px] border border-border bg-surface px-7 pt-7 pb-6'>
            <Logo />
            <header className='flex flex-col gap-0.5'>
              <h1 className='type-title-page text-foreground'>
                Sign in to LakeSpace
              </h1>
              <p className='type-caption text-muted-foreground'>
                Use your LakeSpace username and password.
              </p>
            </header>
            <UserAuthForm redirectTo={redirect} />
          </section>
          <p className='mt-3 type-caption text-center text-muted-foreground'>
            Trouble signing in? Ask your administrator to reset your password.
          </p>
        </div>
      </main>
    </div>
  )
}
